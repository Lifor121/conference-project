const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const crypto = require('node:crypto');

let backendServer;
let backendMode = 'ok';

process.env.MAX_PEERS_PER_ROOM = '2';
process.env.ROOM_CLOSE_DELAY_MS = '5000';
process.env.PEER_DETACH_NOTIFY_MS = '25';
process.env.PEER_DETACH_GRACE_MS = '300';
process.env.STUN_URL = 'stun:stun.example.org:3478';
process.env.TURN_URL = 'turn:turn.example.org:3478';
process.env.TURN_STATIC_AUTH_SECRET = 'test-secret';

const config = require('../src/config');
const { Peer } = require('../src/Peer');
const { workerPool } = require('../src/workers');
const { getRoom } = require('../src/rooms');
const { handlers } = require('../src/handlers');

let idSeq = 0;
let canConsumeResult = true;
let failNextIncomingBitrate = false;
let lastTransportOptions = [];
let createdTransports = [];
let createdProducers = [];
let createdConsumers = [];

function makeFakeWorker({ withWebRtcServer = true } = {}) {
  return {
    pid: 555,
    appData: withWebRtcServer ? { webRtcServer: { id: 'wrs-test' } } : {},
    async createRouter() {
      return {
        closed: false,
        rtpCapabilities: { codecs: [{ mimeType: 'video/VP8' }] },
        canConsume() {
          return canConsumeResult;
        },
        close() {
          this.closed = true;
        },
        async createWebRtcTransport(options) {
          lastTransportOptions.push(options);
          const transport = new EventEmitter();
          transport.id = `tr-${++idSeq}`;
          transport.appData = options.appData;
          transport.iceParameters = { usernameFragment: `ufrag-${idSeq}` };
          transport.iceCandidates = [{ port: 40001, protocol: 'udp' }];
          transport.dtlsParameters = { fingerprints: [] };
          transport.closed = false;
          transport.maxIncomingBitrate = null;
          transport.minOutgoingBitrate = null;
          transport.connectCalls = [];
          transport.close = () => {
            transport.closed = true;
          };
          transport.setMaxIncomingBitrate = async (b) => {
            if (failNextIncomingBitrate) {
              failNextIncomingBitrate = false;
              throw new Error('bitrate failed');
            }
            transport.maxIncomingBitrate = b;
          };
          transport.setMinOutgoingBitrate = async (b) => {
            transport.minOutgoingBitrate = b;
          };
          transport.connect = async (params) => {
            transport.connectCalls.push(params);
          };
          transport.produce = async ({ kind, rtpParameters, appData }) => {
            const producer = new EventEmitter();
            producer.id = `prod-${++idSeq}`;
            producer.kind = kind;
            producer.rtpParameters = rtpParameters;
            producer.appData = appData;
            producer.paused = false;
            producer.closed = false;
            producer.close = () => {
              producer.closed = true;
            };
            producer.pause = async () => {
              producer.paused = true;
            };
            producer.resume = async () => {
              producer.paused = false;
            };
            createdProducers.push(producer);
            return producer;
          };
          transport.consume = async ({ producerId, paused }) => {
            const consumer = new EventEmitter();
            consumer.id = `cons-${++idSeq}`;
            consumer.producerId = producerId;
            consumer.kind = 'video';
            consumer.rtpParameters = { codecs: [] };
            consumer.paused = Boolean(paused);
            consumer.pause = async () => {
              consumer.paused = true;
            };
            consumer.resume = async () => {
              consumer.paused = false;
            };
            createdConsumers.push(consumer);
            return consumer;
          };
          createdTransports.push(transport);
          return transport;
        },
      };
    },
  };
}

function makePeer(id) {
  const socket = {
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
  return new Peer({ socket, id });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

before(async () => {
  backendServer = http.createServer((req, res) => {
    if (backendMode === 'error') {
      res.writeHead(500);
      res.end('fail');
      return;
    }
    if (backendMode === '404') {
      res.writeHead(404);
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: req.url.split('/').pop(), is_active: true }));
  });
  await new Promise((resolve) => backendServer.listen(0, '127.0.0.1', resolve));
  const { port } = backendServer.address();
  config.backendUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  for (const id of ['room-full', 'room-media', 'room-detach', 'room-fallback']) {
    getRoom(id)?.close();
  }
  await new Promise((resolve) => backendServer.close(resolve));
});

beforeEach(() => {
  backendMode = 'ok';
  canConsumeResult = true;
  failNextIncomingBitrate = false;
  lastTransportOptions = [];
  createdTransports = [];
  createdProducers = [];
  createdConsumers = [];
  workerPool.workers = [makeFakeWorker({ withWebRtcServer: true })];
  workerPool.nextIdx = 0;
});

describe('handlers (M3 #1, #2, #3, #5, #6, #7, #8, M4 #3, contracts)', () => {
  it('позволяет resume в полной комнате, но блокирует нового участника с room_full и не пачкает peer', async () => {
    const p1 = makePeer('peer_one_123');
    const p2 = makePeer('peer_two_123');
    await handlers.join(p1, 'room-full', { displayName: 'One' });
    await handlers.join(p2, 'room-full', { displayName: 'Two' });

    const p3 = makePeer('peer_three_12');
    await assert.rejects(
      () => handlers.join(p3, 'room-full', { displayName: 'Three' }),
      (err) => err.code === 'room_full',
    );
    assert.equal(p3.room, null);
    assert.equal(p3.joined, false);

    // Живой участник может вернуться даже при сбое backend (M3 #2) и полной комнате (M3 #1)
    backendMode = 'error';
    const p1Resume = makePeer('peer_one_123');
    const res = await handlers.join(p1Resume, 'room-full', { displayName: 'One' });
    assert.equal(res.resumed, true);
    assert.equal(p1Resume.joined, true);
    assert.equal(p1.socket.closedWith?.code, 4000);

    // Новый участник при сбое backend всё ещё отклоняется
    const p4 = makePeer('peer_four_123');
    await assert.rejects(() => handlers.join(p4, 'room-full', { displayName: 'Four' }));

    getRoom('room-full')?.close();
  });

  it('возвращает iceServers из config.ice с валидным TURN HMAC', async () => {
    const p1 = makePeer('peer_ice_1234');
    const res = await handlers.join(p1, 'room-media', { displayName: 'IceUser' });
    assert.equal(res.iceServers[0].urls, 'stun:stun.example.org:3478');
    const turn = res.iceServers[1];
    assert.equal(turn.urls, 'turn:turn.example.org:3478');
    const expectedCred = crypto
      .createHmac('sha1', 'test-secret')
      .update(turn.username)
      .digest('base64');
    assert.equal(turn.credential, expectedCred);
    getRoom('room-media')?.close();
  });

  it('настраивает WebRtcServer, явные флаги TCP/UDP, битрейты, валидирует dtlsParameters и canConsume', async () => {
    const alice = makePeer('alice_media_1');
    const bob = makePeer('bob_media_123');
    await handlers.join(alice, 'room-media', { displayName: 'Alice' });
    await handlers.join(bob, 'room-media', { displayName: 'Bob' });

    const sendRes = await handlers.createWebRtcTransport(alice, 'room-media', { direction: 'send' });
    assert.deepEqual(lastTransportOptions[0].webRtcServer, { id: 'wrs-test' });
    assert.equal('listenInfos' in lastTransportOptions[0], false);
    assert.equal(lastTransportOptions[0].enableUdp, true);
    assert.equal(lastTransportOptions[0].enableTcp, false);
    assert.equal(lastTransportOptions[0].preferUdp, true);
    assert.equal(createdTransports[0].maxIncomingBitrate, 2_500_000);
    assert.equal(createdTransports[0].minOutgoingBitrate, null);

    // Ошибка setMaxIncomingBitrate закрывает транспорт и не сохраняет его на пире
    failNextIncomingBitrate = true;
    await assert.rejects(
      () => handlers.createWebRtcTransport(bob, 'room-media', { direction: 'send' }),
      { message: 'bitrate failed' },
    );
    assert.equal(createdTransports[1].closed, true);
    assert.equal(bob.transports.size, 0);

    const recvRes = await handlers.createWebRtcTransport(bob, 'room-media', { direction: 'recv' });
    assert.equal(lastTransportOptions[2].initialAvailableOutgoingBitrate, 1_000_000);
    assert.equal(createdTransports[2].minOutgoingBitrate, 100_000);

    // Валидация dtlsParameters в connectWebRtcTransport
    for (const badDtls of [undefined, null, [], 'str', {}, { fingerprints: 'nope' }]) {
      await assert.rejects(
        () => handlers.connectWebRtcTransport(alice, 'room-media', { transportId: sendRes.id, dtlsParameters: badDtls }),
        { message: 'dtlsParameters required' },
      );
    }
    await handlers.connectWebRtcTransport(alice, 'room-media', {
      transportId: sendRes.id,
      dtlsParameters: { fingerprints: [{ algorithm: 'sha-256', value: 'AA' }] },
    });
    assert.equal(createdTransports[0].connectCalls.length, 1);

    // produce и проверка отсутствия score-спама (M3 #7)
    const prodRes = await handlers.produce(alice, 'room-media', {
      transportId: sendRes.id,
      kind: 'video',
      rtpParameters: { codecs: [] },
      source: 'screen',
    });
    assert.equal(createdProducers[0].listenerCount('score'), 0);

    // Валидация rtpCapabilities и router.canConsume()
    for (const badRtp of [undefined, null, [], 'str']) {
      await assert.rejects(
        () => handlers.consume(bob, 'room-media', {
          transportId: recvRes.id,
          producerId: prodRes.id,
          rtpCapabilities: badRtp,
        }),
        { message: 'rtpCapabilities required' },
      );
    }

    canConsumeResult = false;
    await assert.rejects(
      () => handlers.consume(bob, 'room-media', {
        transportId: recvRes.id,
        producerId: prodRes.id,
        rtpCapabilities: { codecs: [] },
      }),
      { message: 'Cannot consume producer' },
    );

    canConsumeResult = true;
    const consRes = await handlers.consume(bob, 'room-media', {
      transportId: recvRes.id,
      producerId: prodRes.id,
      rtpCapabilities: { codecs: [] },
    });
    assert.equal(createdConsumers[0].listenerCount('score'), 0);
    assert.equal(createdConsumers[0].paused, true);

    // resumeConsumer / pauseConsumer (M7 #1 контракт)
    await handlers.resumeConsumer(bob, 'room-media', { consumerId: consRes.id });
    assert.equal(createdConsumers[0].paused, false);
    await handlers.pauseConsumer(bob, 'room-media', { consumerId: consRes.id });
    assert.equal(createdConsumers[0].paused, true);
    await assert.rejects(
      () => handlers.pauseConsumer(bob, 'room-media', { consumerId: 'missing' }),
      { message: 'Consumer not found' },
    );

    // closeProducer (M5 #2 контракт)
    await handlers.closeProducer(alice, 'room-media', { producerId: prodRes.id });
    assert.equal(alice.producers.has(prodRes.id), false);
    assert.equal(createdProducers[0].closed, true);
    assert.equal(
      bob.socket.sent.some((m) => m.notification === 'producerClosed' && m.data.producerId === prodRes.id),
      true,
    );
    await assert.rejects(
      () => handlers.closeProducer(alice, 'room-media', { producerId: prodRes.id }),
      { message: 'Producer not found' },
    );

    getRoom('room-media')?.close();
  });

  it('использует listenInfos как fallback при отсутствии worker.appData.webRtcServer', async () => {
    workerPool.workers = [makeFakeWorker({ withWebRtcServer: false })];
    const p1 = makePeer('fallback_peer_1');
    await handlers.join(p1, 'room-fallback', { displayName: 'Fallback' });
    await handlers.createWebRtcTransport(p1, 'room-fallback', { direction: 'send' });

    assert.equal('webRtcServer' in lastTransportOptions[0], false);
    assert.deepEqual(lastTransportOptions[0].listenInfos, config.mediasoup.listenInfos);
    getRoom('room-fallback')?.close();
  });

  it('peerInfo.detached отражает detachNotified, а не мгновенный detached', async () => {
    const room = await (async () => {
      const a = makePeer('alice_det_123');
      const b = makePeer('bob_det_12345');
      await handlers.join(a, 'room-detach', { displayName: 'Alice' });
      await handlers.join(b, 'room-detach', { displayName: 'Bob' });
      const r = getRoom('room-detach');
      r.onPeerSocketClose(a, 4001);

      const beforeNotify = await handlers.join(b, 'room-detach', { displayName: 'Bob' });
      assert.equal(beforeNotify.peers[0].detached, false);

      await sleep(40);
      const afterNotify = await handlers.join(b, 'room-detach', { displayName: 'Bob' });
      assert.equal(afterNotify.peers[0].detached, true);
      return r;
    })();
    room?.close();
  });
});
