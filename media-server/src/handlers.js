const crypto = require('node:crypto');

const config = require('./config');
const { getOrCreateRoom, getRoom, waitForRoomClose } = require('./rooms');
const { validateRoomForJoin } = require('./backend');
const { workerPool } = require('./workers');

// все хендлеры: (peer, roomId, data) => data для ответа.
// ошибка = throw Error, уйдёт клиенту как {ok: false, error}

function peerInfo(peer) {
  return {
    id: peer.id,
    displayName: peer.displayName,
    // detached — участнику уже разослали peerDetached (показывает бейдж «переподключается…»)
    detached: Boolean(peer.detachNotified),
    producers: [...peer.producers.values()].map((p) => ({
      producerId: p.id,
      kind: p.kind,
      source: p.appData.source,
      paused: p.paused,
    })),
  };
}

function assertJoined(peer) {
  if (!peer.joined) throw new Error('Not joined');
}

// живые транспорты пира — отдаём в join-ответе: вернувшемуся после обрыва
// хватает ICE-рестарта, полная пересборка не обязательна
function transportsInfo(peer) {
  return [...peer.transports.values()].map((t) => ({
    id: t.id,
    direction: t.appData.direction,
  }));
}

// ICE-серверы клиента: STUN + TURN. coturn работает в режиме REST API
// (--static-auth-secret): статические логин/пароль он НЕ принимает —
// пароль должен быть HMAC от имени. Поэтому креды выпускаем на лету:
// username = "expiry:peerId" (expiry — unix-секунды),
// credential = base64(hmac-sha1(secret, username)) — так их ждёт coturn.
// Секрет один и тот же у coturn (--static-auth-secret) и здесь.
function turnIceServers(peer) {
  const servers = [];
  if (config.ice.stunUrl) servers.push({ urls: config.ice.stunUrl });

  const turnUrl = config.ice.turnUrl;
  const secret = config.ice.turnStaticAuthSecret;
  if (turnUrl && secret) {
    const expiry = Math.floor(Date.now() / 1000) + config.app.turnCredTtlSec;
    const username = `${expiry}:${peer?.id ?? 'anonymous'}`;
    const credential = crypto.createHmac('sha1', secret).update(username).digest('base64');
    servers.push({ urls: turnUrl, username, credential });
  }
  return servers;
}

// join

async function join(peer, roomId, data) {
  const displayName = typeof data.displayName === 'string' ? data.displayName.trim() : '';
  if (!displayName || displayName.length > 64) throw new Error('Invalid displayName');

  // Повторный join на том же сокете идемпотентен: возвращаем актуальное состояние и живые транспорты
  if (peer.joined) {
    return {
      rtpCapabilities: peer.room.rtpCapabilities,
      peers: [...peer.room.peers.values()].filter((p) => p.id !== peer.id).map(peerInfo),
      iceServers: turnIceServers(peer),
      resumed: true,
      transports: transportsInfo(peer),
    };
  }

  await waitForRoomClose(roomId);

  // живая сессия в памяти переживает временный сбой backend при переподключении
  const existingRoom = getRoom(roomId);
  if (!existingRoom?.peers.has(peer.id)) {
    await validateRoomForJoin(roomId);
  }
  const room = await getOrCreateRoom(roomId, workerPool);

  // При возврате с тем же peerId переносим медиа-сессию со старого сокета для ICE restart
  const resumed = room.adoptSameIdPeer(peer);

  // Лимит проверяем после takeover, чтобы «призрак» не занимал слот
  if (!resumed && room.isFull()) {
    const err = new Error('Room is full');
    err.code = 'room_full';
    throw err;
  }

  peer.displayName = displayName;
  peer.joined = true;
  room.addPeer(peer);

  // Вернувшийся участник не «исчезал» для остальных — newPeer шлём только новичкам
  if (!resumed) {
    for (const other of room.peers.values()) {
      if (other.id !== peer.id) {
        other.send('newPeer', { peerId: peer.id, displayName });
      }
    }
  }

  return {
    rtpCapabilities: room.rtpCapabilities,
    peers: [...room.peers.values()].filter((p) => p.id !== peer.id).map(peerInfo),
    iceServers: turnIceServers(peer),
    resumed,
    transports: transportsInfo(peer),
  };
}

// Явный выход (кнопка «Выйти» / pagehide): закрываем сессию сразу, без grace (страховка к close 1000)
async function leave(peer) {
  if (peer.room && !peer.superseded && peer.joined) {
    console.log(`[room ${peer.room.id}] ${peer.displayName} вышел (leave) — убираем сразу`);
    peer.room.removePeer(peer.id);
  }
  return {};
}

// WebRTC-транспорты

async function createWebRtcTransport(peer, _roomId, data) {
  assertJoined(peer);

  const { direction } = data;
  if (direction !== 'send' && direction !== 'recv') {
    throw new Error("direction must be 'send' or 'recv'");
  }

  // При пересоздании транспорта закрываем прежний того же направления
  for (const [id, t] of peer.transports) {
    if (t.appData.direction === direction) {
      peer.transports.delete(id);
      t.close();
    }
  }

  const {
    enableUdp,
    enableTcp,
    preferUdp,
    initialAvailableOutgoingBitrate,
    maxIncomingBitrate,
    minimumAvailableOutgoingBitrate,
  } = config.mediasoup.webRtcTransport;
  const webRtcServer = peer.room.worker?.appData?.webRtcServer;

  const options = {
    ...(webRtcServer ? { webRtcServer } : { listenInfos: config.mediasoup.listenInfos }),
    // передаём enableTcp явно, т.к. Router при наличии webRtcServer по умолчанию включает TCP
    enableUdp,
    enableTcp,
    preferUdp,
    appData: { direction },
  };
  // стартовый лимит исходящего битрейта важен для recv (поток сервер → клиент)
  if (direction === 'recv' && initialAvailableOutgoingBitrate > 0) {
    options.initialAvailableOutgoingBitrate = initialAvailableOutgoingBitrate;
  }

  const transport = await peer.room.router.createWebRtcTransport(options);
  try {
    if (direction === 'send' && maxIncomingBitrate > 0) {
      await transport.setMaxIncomingBitrate(maxIncomingBitrate);
    }
    if (direction === 'recv' && minimumAvailableOutgoingBitrate > 0) {
      await transport.setMinOutgoingBitrate(minimumAvailableOutgoingBitrate);
    }
  } catch (err) {
    transport.close();
    throw err;
  }

  console.log(
    `[transport ${direction}] ports: ${transport.iceCandidates.map((c) => `${c.port}/${c.protocol}`).join(', ')}`,
  );

  peer.transports.set(transport.id, transport);

  transport.on('icestatechange', (state) => {
    console.log(`[transport ${direction} ${transport.id.slice(0, 8)}] ice: ${state}`);
  });
  transport.on('dtlsstatechange', (state) => {
    if (state === 'failed' || state === 'closed') {
      console.log(`[transport ${direction} ${transport.id.slice(0, 8)}] dtls: ${state}`);
    }
  });

  return {
    id: transport.id,
    direction,
    iceParameters: transport.iceParameters,
    iceCandidates: transport.iceCandidates,
    dtlsParameters: transport.dtlsParameters,
  };
}

async function connectWebRtcTransport(peer, _roomId, data) {
  assertJoined(peer);
  const transport = peer.transports.get(data.transportId);
  if (!transport) throw new Error('Transport not found');
  const dtls = data.dtlsParameters;
  if (!dtls || typeof dtls !== 'object' || Array.isArray(dtls) || !Array.isArray(dtls.fingerprints)) {
    throw new Error('dtlsParameters required');
  }
  await transport.connect({ dtlsParameters: dtls });
  return {};
}

// Обновляет ICE без пересоздания транспорта и DTLS (например, при смене сети)
async function restartIce(peer, _roomId, data) {
  assertJoined(peer);
  const transport = peer.transports.get(data.transportId);
  if (!transport) throw new Error('Transport not found');
  await transport.restartIce();
  console.log(`[transport ${transport.appData.direction} ${transport.id.slice(0, 8)}] ICE restart по запросу клиента`);
  return { iceParameters: transport.iceParameters };
}

//  публикация и приём потоков

function notifyProducerClosed(peer, producer) {
  for (const other of peer.room.peers.values()) {
    if (other.id !== peer.id) {
      other.send('producerClosed', { peerId: peer.id, producerId: producer.id });
    }
  }
}

async function produce(peer, _roomId, data) {
  assertJoined(peer);

  const transport = peer.transports.get(data.transportId);
  if (!transport) throw new Error('Transport not found');
  if (transport.appData.direction !== 'send') throw new Error('Not a send transport');
  if (data.kind !== 'audio' && data.kind !== 'video') throw new Error('Invalid kind');
  if (!data.rtpParameters) throw new Error('rtpParameters required');

  const source = data.source === 'screen' ? 'screen' : 'webcam';

  // повторная публикация того же источника (переключение камеры и т.п.):
  // старый producer закрываем, остальные получат producerClosed
  for (const [id, prod] of peer.producers) {
    if (prod.kind === data.kind && prod.appData.source === source) {
      peer.producers.delete(id);
      prod.close();
      notifyProducerClosed(peer, prod);
    }
  }

  const producer = await transport.produce({
    kind: data.kind,
    rtpParameters: data.rtpParameters,
    appData: { source },
  });
  peer.producers.set(producer.id, producer);

  producer.on('transportclose', () => peer.producers.delete(producer.id));

  for (const other of peer.room.peers.values()) {
    if (other.id !== peer.id) {
      other.send('newProducer', { peerId: peer.id, producerId: producer.id, kind: producer.kind, source });
    }
  }

  console.log(`[producer] ${peer.displayName}: ${data.kind}/${source} (${producer.id.slice(0, 8)})`);
  return { id: producer.id };
}

async function consume(peer, _roomId, data) {
  assertJoined(peer);

  const transport = peer.transports.get(data.transportId);
  if (!transport) throw new Error('Transport not found');
  if (transport.appData.direction !== 'recv') throw new Error('Not a recv transport');
  const rtp = data.rtpCapabilities;
  if (!rtp || typeof rtp !== 'object' || Array.isArray(rtp)) {
    throw new Error('rtpCapabilities required');
  }

  const found = peer.room.findProducer(data.producerId);
  if (!found) throw new Error('Producer not found');
  const [owner, producer] = found;
  if (owner.id === peer.id) throw new Error('Cannot consume own producer');
  if (!peer.room.router.canConsume({ producerId: producer.id, rtpCapabilities: rtp })) {
    throw new Error('Cannot consume producer');
  }

  // создаём consumer на паузе — клиент подготовит track и вызовет resumeConsumer
  const consumer = await transport.consume({
    producerId: producer.id,
    rtpCapabilities: rtp,
    paused: true,
  });
  peer.consumers.set(consumer.id, consumer);

  consumer.on('transportclose', () => peer.consumers.delete(consumer.id));
  consumer.on('producerclose', () => {
    peer.consumers.delete(consumer.id);
    peer.send('consumerClosed', { consumerId: consumer.id });
  });

  console.log(`[consumer] ${owner.displayName} → ${peer.displayName}: ${producer.appData.source}/${consumer.kind}`);

  return {
    id: consumer.id,
    producerId: producer.id,
    peerId: owner.id,
    kind: consumer.kind,
    rtpParameters: consumer.rtpParameters,
    source: producer.appData.source,
    producerPaused: producer.paused,
  };
}

async function resumeConsumer(peer, _roomId, data) {
  assertJoined(peer);
  const consumer = peer.consumers.get(data.consumerId);
  if (!consumer) throw new Error('Consumer not found');
  console.log(
    `[resumeConsumer] ${peer.displayName}: ${data.consumerId.slice(0, 8)}, был на паузе: ${consumer.paused}`
  );
  await consumer.resume();
  return {};
}

async function pauseConsumer(peer, _roomId, data) {
  assertJoined(peer);
  const consumer = peer.consumers.get(data.consumerId);
  if (!consumer) throw new Error('Consumer not found');
  await consumer.pause();
  return {};
}

// пауза/возобновление своих producers (mute, камера)

function notifyProducerState(peer, producer, notification) {
  for (const other of peer.room.peers.values()) {
    if (other.id !== peer.id) {
      other.send(notification, { peerId: peer.id, producerId: producer.id });
    }
  }
}

async function pauseProducer(peer, _roomId, data) {
  assertJoined(peer);
  const producer = peer.producers.get(data.producerId);
  if (!producer) throw new Error('Producer not found');
  await producer.pause();
  notifyProducerState(peer, producer, 'producerPaused');
  console.log(`[producer] ${peer.displayName}: pause ${producer.appData.source}/${producer.kind}`);
  return {};
}

async function resumeProducer(peer, _roomId, data) {
  assertJoined(peer);
  const producer = peer.producers.get(data.producerId);
  if (!producer) throw new Error('Producer not found');
  await producer.resume();
  notifyProducerState(peer, producer, 'producerResumed');
  console.log(`[producer] ${peer.displayName}: resume ${producer.appData.source}/${producer.kind}`);
  return {};
}

async function closeProducer(peer, _roomId, data) {
  assertJoined(peer);
  const producer = peer.producers.get(data.producerId);
  if (!producer) throw new Error('Producer not found');
  peer.producers.delete(producer.id);
  producer.close();
  notifyProducerClosed(peer, producer);
  console.log(`[producer] ${peer.displayName}: close ${producer.appData.source}/${producer.kind}`);
  return {};
}

const handlers = {
  join,
  leave,
  createWebRtcTransport,
  connectWebRtcTransport,
  restartIce,
  produce,
  consume,
  resumeConsumer,
  pauseConsumer,
  pauseProducer,
  resumeProducer,
  closeProducer,
};

module.exports = { handlers };
