const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');

process.env.ROOM_CLOSE_DELAY_MS = '35';
process.env.PEER_DETACH_NOTIFY_MS = '25';
process.env.PEER_DETACH_GRACE_MS = '120';

const { Room } = require('../src/Room');
const { Peer } = require('../src/Peer');
const { getOrCreateRoom, getRoom, roomStats } = require('../src/rooms');

const createdRooms = [];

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

function makeFakeRouter() {
  return {
    closed: false,
    rtpCapabilities: { codecs: [] },
    close() {
      this.closed = true;
    },
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  while (createdRooms.length > 0) {
    createdRooms.pop().close();
  }
});

describe('rooms & Room lifecycle (M3 #4, M3 #8)', () => {
  it('не оставляет отравленную комнату при сбое createRouter и позволяет повторное создание', async () => {
    let attempt = 0;
    const fakePool = {
      next() {
        return {
          pid: 101,
          async createRouter() {
            attempt += 1;
            if (attempt === 1) throw new Error('router boom');
            return makeFakeRouter();
          },
        };
      },
    };

    await assert.rejects(() => getOrCreateRoom('room-poison', fakePool), { message: 'router boom' });
    assert.equal(getRoom('room-poison'), null);
    assert.equal(roomStats().some((r) => r.id === 'room-poison'), false);

    const room = await getOrCreateRoom('room-poison', fakePool);
    createdRooms.push(room);
    assert.equal(getRoom('room-poison'), room);
    assert.equal(room.closed, false);
  });

  it('init() отклоняется на закрытой комнате и закрывает запоздавший роутер при close() во время init', async () => {
    const closedRoom = new Room({ roomId: 'r-closed', worker: {}, maxPeers: 5 });
    closedRoom.close();
    await assert.rejects(() => closedRoom.init(), { message: 'Room closed' });

    let resolveRouter;
    const lateRouter = makeFakeRouter();
    const pendingWorker = {
      pid: 202,
      createRouter() {
        return new Promise((resolve) => {
          resolveRouter = resolve;
        });
      },
    };

    const room = new Room({ roomId: 'r-race', worker: pendingWorker, maxPeers: 5 });
    const initPromise = room.init();
    room.close();
    resolveRouter(lateRouter);

    await assert.rejects(() => initPromise, { message: 'Room closed' });
    assert.equal(lateRouter.closed, true);
    assert.equal(room.router, null);

    // Повторный init после ошибки/закрытия не возвращает кэшированный промис
    await assert.rejects(() => room.init(), { message: 'Room closed' });
  });

  it('scheduleClose() не закрывает комнату, пока в ней есть участники или она уже закрыта', async () => {
    const router = makeFakeRouter();
    const room = new Room({
      roomId: 'r-schedule',
      worker: { pid: 303, createRouter: async () => router },
      maxPeers: 5,
    });
    createdRooms.push(room);
    await room.init();

    // Запускаем таймер закрытия на пустой комнате, затем сразу добавляем пира
    room.scheduleClose();
    const peer = new Peer({ socket: makeSocket(), id: 'peer_12345678' });
    peer.displayName = 'Alice';
    peer.joined = true;
    room.addPeer(peer);

    // Прямой вызов scheduleClose() при peers.size > 0 — no-op
    room.scheduleClose();
    await sleep(60);
    assert.equal(room.closed, false);
    assert.equal(router.closed, false);

    room.close();
    assert.equal(room._closeTimer, null);
    room.scheduleClose();
    assert.equal(room._closeTimer, null);
  });

  it('шлёт peerResumed только если наблюдателям ранее уходил peerDetached', async () => {
    const room = new Room({
      roomId: 'r-detach',
      worker: { pid: 404, createRouter: async () => makeFakeRouter() },
      maxPeers: 5,
    });
    createdRooms.push(room);
    await room.init();

    const bobSocket = makeSocket();
    const bob = new Peer({ socket: bobSocket, id: 'bob_12345678' });
    bob.displayName = 'Bob';
    bob.joined = true;
    room.addPeer(bob);

    const aliceSocket1 = makeSocket();
    const alice1 = new Peer({ socket: aliceSocket1, id: 'alice_123456' });
    alice1.displayName = 'Alice';
    alice1.joined = true;
    room.addPeer(alice1);

    // Быстрый реконнект до peerDetachNotifyMs — без peerDetached и без peerResumed
    room.onPeerSocketClose(alice1, 4001);
    assert.equal(alice1.detached, true);
    assert.equal(alice1.detachNotified, false);

    const aliceSocket2 = makeSocket();
    const alice2 = new Peer({ socket: aliceSocket2, id: 'alice_123456' });
    const resumedFast = room.adoptSameIdPeer(alice2);
    assert.equal(resumedFast, true);
    assert.equal(alice1.detached, false);
    assert.equal(alice1.detachNotified, false);
    assert.equal(aliceSocket1.closedWith?.code, 4000);
    assert.equal(bobSocket.sent.some((m) => m.notification === 'peerResumed'), false);

    // Медленный реконнект после peerDetachNotifyMs — peerDetached и затем peerResumed
    room.onPeerSocketClose(alice2, 4001);
    await sleep(45);
    assert.equal(alice2.detachNotified, true);
    assert.equal(bobSocket.sent.some((m) => m.notification === 'peerDetached' && m.data.peerId === alice2.id), true);

    const aliceSocket3 = makeSocket();
    const alice3 = new Peer({ socket: aliceSocket3, id: 'alice_123456' });
    const resumedSlow = room.adoptSameIdPeer(alice3);
    assert.equal(resumedSlow, true);
    assert.equal(alice2.detached, false);
    assert.equal(alice2.detachNotified, false);
    assert.equal(bobSocket.sent.some((m) => m.notification === 'peerResumed' && m.data.peerId === alice3.id), true);
  });
});
