const { describe, it, before, after, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.ROOM_CLOSE_DELAY_MS = '30';
process.env.SIGNALING_PING_INTERVAL_MS = '60000';
process.env.MEDIA_HEALTH_INTERVAL_MS = '60000';
process.env.BACKEND_URL = 'http://backend.test:8000';

const config = require('../src/config');
const { Peer } = require('../src/Peer');
const { getOrCreateRoom, getRoom } = require('../src/rooms');
const { handlers } = require('../src/handlers');
const { app, server, wss } = require('../src/index');

let baseUrl;
const createdRooms = [];
const originalFetch = globalThis.fetch;

function makeSocket() {
  return {
    OPEN: 1,
    readyState: 1,
    sent: [],
    closedWith: null,
    send(raw) {
      this.sent.push(JSON.parse(raw));
    },
    close(code, reason) {
      this.readyState = 3;
      this.closedWith = { code, reason };
    },
  };
}

function makeFakePool({ failRouter = false } = {}) {
  return {
    next() {
      return {
        pid: 707,
        async createRouter() {
          if (failRouter) throw new Error('router init failed');
          return {
            closed: false,
            rtpCapabilities: { codecs: [] },
            close() {
              this.closed = true;
            },
          };
        },
      };
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  globalThis.fetch = originalFetch;
  while (createdRooms.length > 0) {
    createdRooms.pop().close({ notifyBackend: false });
  }
  await new Promise((resolve) => wss.close(() => server.close(resolve)));
});

beforeEach(() => {
  config.internalApiSecret = '';
  globalThis.fetch = originalFetch;
});

afterEach(() => {
  config.internalApiSecret = '';
  globalThis.fetch = originalFetch;
  while (createdRooms.length > 0) {
    createdRooms.pop().close({ notifyBackend: false });
  }
});

describe('media-server chat & room-close lifecycle (M3)', () => {
  it('POST /internal/rooms/:roomId/chat шлёт chatMessage только joined и не закрытым пирам, проверяет X-Internal-Token и тело', async () => {
    const room = await getOrCreateRoom('chat-room-1', makeFakePool());
    createdRooms.push(room);

    const joinedSock = makeSocket();
    const joinedPeer = new Peer({ socket: joinedSock, id: 'peer_joined_1' });
    joinedPeer.displayName = 'Alice';
    joinedPeer.joined = true;
    room.addPeer(joinedPeer);

    const unjoinedSock = makeSocket();
    const unjoinedPeer = new Peer({ socket: unjoinedSock, id: 'peer_unjoined_2' });
    unjoinedPeer.joined = false;
    room.addPeer(unjoinedPeer);

    const closedSock = makeSocket();
    const closedPeer = new Peer({ socket: closedSock, id: 'peer_closed_3' });
    closedPeer.joined = true;
    closedPeer.closed = true;
    room.addPeer(closedPeer);

    const msgPayload = {
      id: 'msg-1',
      room_id: 'chat-room-1',
      seq: 1,
      peer_id: 'peer_joined_1',
      sender_name: 'Alice',
      text: 'Привет!',
      attachments: [],
      created_at: '2026-12-24T22:35:00Z',
    };

    const res = await fetch(`${baseUrl}/internal/rooms/chat-room-1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgPayload),
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { delivered: 1 });

    assert.deepEqual(joinedSock.sent, [{ notification: 'chatMessage', data: msgPayload }]);
    assert.equal(unjoinedSock.sent.length, 0);
    assert.equal(closedSock.sent.length, 0);

    // Невалидный payload -> 400
    const badRes = await fetch(`${baseUrl}/internal/rooms/chat-room-1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text: 'missing id' }),
    });
    assert.equal(badRes.status, 400);

    // Несуществующая комната -> 200 delivered: 0
    const missingRes = await fetch(`${baseUrl}/internal/rooms/no-such-room/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgPayload),
    });
    assert.equal(missingRes.status, 200);
    assert.deepEqual(await missingRes.json(), { delivered: 0 });

    // При заданном INTERNAL_API_SECRET неверный/отсутствующий токен даёт 403
    config.internalApiSecret = 'top-secret';
    const forbiddenRes = await fetch(`${baseUrl}/internal/rooms/chat-room-1/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(msgPayload),
    });
    assert.equal(forbiddenRes.status, 403);

    const authOkRes = await fetch(`${baseUrl}/internal/rooms/chat-room-1/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': 'top-secret',
      },
      body: JSON.stringify(msgPayload),
    });
    assert.equal(authOkRes.status, 200);
    assert.deepEqual(await authOkRes.json(), { delivered: 1 });
  });

  it('POST /internal/rooms/:roomId/chat/delete шлёт chatMessageDeleted joined-пирам и проверяет токен/тело', async () => {
    const room = await getOrCreateRoom('chat-del-room-1', makeFakePool());
    createdRooms.push(room);

    const joinedSock = makeSocket();
    const joinedPeer = new Peer({ socket: joinedSock, id: 'peer_del_joined' });
    joinedPeer.joined = true;
    room.addPeer(joinedPeer);

    const unjoinedSock = makeSocket();
    const unjoinedPeer = new Peer({ socket: unjoinedSock, id: 'peer_del_wait' });
    unjoinedPeer.joined = false;
    room.addPeer(unjoinedPeer);

    const badRes = await fetch(`${baseUrl}/internal/rooms/chat-del-room-1/chat/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    assert.equal(badRes.status, 400);

    const okRes = await fetch(`${baseUrl}/internal/rooms/chat-del-room-1/chat/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'msg-42' }),
    });
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { delivered: 1 });
    assert.deepEqual(joinedSock.sent, [
      { notification: 'chatMessageDeleted', data: { roomId: 'chat-del-room-1', messageId: 'msg-42' } },
    ]);
    assert.equal(unjoinedSock.sent.length, 0);

    config.internalApiSecret = 'del-secret';
    const forbiddenRes = await fetch(`${baseUrl}/internal/rooms/chat-del-room-1/chat/delete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ messageId: 'msg-42' }),
    });
    assert.equal(forbiddenRes.status, 403);
  });

  it('POST /internal/rooms/:roomId/close шлёт roomClosed и закрывает комнату без вызова backend (notifyBackend: false)', async () => {
    const backendCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://backend.test:8000')) {
        backendCalls.push({ url: String(url), method: init.method || 'GET' });
        return new Response(null, { status: 204 });
      }
      return originalFetch(url, init);
    };

    const room = await getOrCreateRoom('close-room-1', makeFakePool());
    createdRooms.push(room);

    const sockA = makeSocket();
    const peerA = new Peer({ socket: sockA, id: 'peer_close_a' });
    peerA.joined = true;
    room.addPeer(peerA);

    const sockWait = makeSocket();
    const peerWait = new Peer({ socket: sockWait, id: 'peer_close_wait' });
    peerWait.joined = false;
    room.addPeer(peerWait);

    const res = await fetch(`${baseUrl}/internal/rooms/close-room-1/close`, { method: 'POST' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { closed: true });

    assert.equal(room.closed, true);
    assert.equal(getRoom('close-room-1'), null);
    assert.deepEqual(sockA.sent, [{ notification: 'roomClosed', data: { roomId: 'close-room-1' } }]);
    assert.equal(sockWait.sent.length, 0);
    assert.equal(backendCalls.length, 0);

    // Повторный вызов по закрытой/отсутствующей комнате возвращает closed: false
    const secondRes = await fetch(`${baseUrl}/internal/rooms/close-room-1/close`, { method: 'POST' });
    assert.equal(secondRes.status, 200);
    assert.deepEqual(await secondRes.json(), { closed: false });
  });

  it('автоматическое закрытие пустой комнаты вызывает closeRoomInBackend с ограниченными ретраями, а createRouter-ошибка не трогает backend', async () => {
    const deleteCalls = [];
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://backend.test:8000')) {
        deleteCalls.push({ url: String(url), method: init.method });
        if (deleteCalls.length < 3) {
          return new Response('server error', { status: 500 });
        }
        return new Response(null, { status: 204 });
      }
      return originalFetch(url, init);
    };

    // Сбой createRouter не должен вызывать DELETE в backend
    await assert.rejects(
      () => getOrCreateRoom('router-fail-room', makeFakePool({ failRouter: true })),
      { message: 'router init failed' },
    );
    assert.equal(deleteCalls.length, 0);

    // Успешно созданная пустая комната по ROOM_CLOSE_DELAY_MS закрывается и ретраит DELETE до успеха (3 попытки)
    const room = await getOrCreateRoom('auto-close-room', makeFakePool());
    createdRooms.push(room);
    await sleep(60);

    assert.equal(room.closed, true);
    await new Promise((resolve) => setTimeout(resolve, 900));
    assert.equal(deleteCalls.length, 3);
    assert.deepEqual(
      deleteCalls.map((c) => `${c.method} ${c.url}`),
      [
        'DELETE http://backend.test:8000/api/rooms/auto-close-room',
        'DELETE http://backend.test:8000/api/rooms/auto-close-room',
        'DELETE http://backend.test:8000/api/rooms/auto-close-room',
      ],
    );
  });

  it('closingRooms блокирует мгновенный rejoin в getOrCreateRoom до завершения closeRoomInBackend', async () => {
    let resolveDelete;
    let deleteStarted = false;
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://backend.test:8000')) {
        deleteStarted = true;
        await new Promise((resolve) => {
          resolveDelete = resolve;
        });
        return new Response(null, { status: 204 });
      }
      return originalFetch(url, init);
    };

    const room1 = await getOrCreateRoom('rejoin-guard-room', makeFakePool());
    room1.close();
    assert.equal(deleteStarted, true);

    let secondResolved = false;
    const rejoinPromise = getOrCreateRoom('rejoin-guard-room', makeFakePool()).then((r) => {
      secondResolved = true;
      createdRooms.push(r);
      return r;
    });

    await sleep(25);
    assert.equal(secondResolved, false);

    resolveDelete();
    const room2 = await rejoinPromise;
    assert.equal(secondResolved, true);
    assert.notEqual(room2, room1);
    assert.equal(app != null, true);
  });

  it('handlers.join ждёт завершения closeRoomInBackend в closingRooms до validateRoomForJoin и не создаёт зомби-комнату', async () => {
    let backendActive = true;
    let resolveDelete;
    const callOrder = [];

    globalThis.fetch = async (url, init = {}) => {
      if (String(url).startsWith('http://backend.test:8000/api/rooms/join-race-room')) {
        const method = init.method || 'GET';
        callOrder.push(method);
        if (method === 'DELETE') {
          await new Promise((resolve) => {
            resolveDelete = resolve;
          });
          backendActive = false;
          return new Response(null, { status: 204 });
        }
        return new Response(
          JSON.stringify({ id: 'join-race-room', name: 'race', is_active: backendActive }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }
      return originalFetch(url, init);
    };

    const room1 = await getOrCreateRoom('join-race-room', makeFakePool());
    room1.close();

    const latePeer = new Peer({ socket: makeSocket(), id: 'peer_rejoin_race' });
    const joinPromise = handlers.join(latePeer, 'join-race-room', { displayName: 'Bob' });

    await sleep(25);
    assert.deepEqual(callOrder, ['DELETE']);

    resolveDelete();
    await assert.rejects(() => joinPromise, { code: 'room_closed' });
    assert.deepEqual(callOrder, ['DELETE', 'GET']);
    assert.equal(getRoom('join-race-room'), null);
  });
});
