const express = require('express');
const http = require('node:http');
const { WebSocketServer } = require('ws');
const config = require('./config');
const { workerPool } = require('./workers');
const { roomStats, checkAllRoomsMediaHealth } = require('./rooms');
const { Peer } = require('./Peer');
const { handlers } = require('./handlers');

const app = express();
const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const PING_PAYLOAD = JSON.stringify({ notification: 'ping', data: {} });

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', service: 'media-server' });
});

app.get('/stats', (req, res) => {
  // ограничиваем внутреннюю метрику loopback, чтобы не светить комнаты/вокеров наружу
  if (!LOOPBACK_IPS.has(req.socket?.remoteAddress)) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }
  res.json({ workers: workerPool.size, rooms: roomStats() });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws', maxPayload: 1024 * 1024 });

// Браузер отвечает на protocol-level ping автоматически; два пропуска подряд — сокет мёртв
const HEARTBEAT_MS = 10000;

const heartbeat = setInterval(() => {
  for (const client of wss.clients) {
    if (client.isAlive === false) {
      client.terminate();
      continue;
    }
    client.isAlive = false;
    client.ping();
  }
}, HEARTBEAT_MS);

// Дублируем ping JSON-сообщением, т.к. браузер скрывает protocol-level ping от JS-страницы
const appPing = setInterval(() => {
  for (const client of wss.clients) {
    if (client.readyState === client.OPEN) {
      client.send(PING_PAYLOAD);
    }
  }
}, config.app.pingIntervalMs);

const mediaHealth = setInterval(checkAllRoomsMediaHealth, config.app.mediaHealthIntervalMs);

wss.on('close', () => {
  clearInterval(heartbeat);
  clearInterval(appPing);
  clearInterval(mediaHealth);
});

function rejectHandshake(socket, message) {
  socket.send(JSON.stringify({ notification: 'error', data: { message } }), (err) => {
    // код 4002 сообщает клиенту об ошибке handshake, чтобы он не уходил в цикл реконнекта
    if (!err && socket.readyState === socket.OPEN) socket.close(4002, message);
  });
}

wss.on('connection', (socket, req) => {
  socket.isAlive = true;
  socket.on('pong', () => { socket.isAlive = true; });
  const url = new URL(req.url, 'http://localhost');
  const roomId = url.searchParams.get('roomId');
  const peerId = url.searchParams.get('peerId');

  let peer = null;
  // вешаем обработчик error до ранних return, чтобы сброс сокета при отказе не ронял процесс
  socket.on('error', (err) => {
    const id = (peer?.id ?? peerId ?? 'unknown').slice(0, 8);
    console.error(`[ws] socket error peer=${id}: ${err.message}`);
  });

  if (!roomId) {
    rejectHandshake(socket, 'roomId query param is required');
    return;
  }

  // стабильный id вкладки: по нему опознаём вернувшегося участника.
  // отсутствует только у старых клиентов — тогда id сгенерируем сами
  if (peerId !== null && !/^[A-Za-z0-9_-]{8,64}$/.test(peerId)) {
    rejectHandshake(socket, 'Invalid peerId');
    return;
  }

  peer = new Peer({ socket, id: peerId });
  console.log(`[ws] connect peer=${peer.id.slice(0, 8)} room=${roomId}`);

  socket.on('message', async (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (typeof msg?.method !== 'string') return;

    const handler = handlers[msg.method];
    if (!handler) {
      socket.send(JSON.stringify({ id: msg.id ?? null, ok: false, error: `Unknown method: ${msg.method}` }));
      return;
    }

    try {
      const data = await handler(peer, roomId, msg.data ?? {});
      socket.send(JSON.stringify({ id: msg.id ?? null, ok: true, data: data ?? {} }));
    } catch (err) {
      console.error(`[ws] ${msg.method} error (peer=${peer.id.slice(0, 8)}): ${err.message}`);
      socket.send(JSON.stringify({ id: msg.id ?? null, ok: false, error: err.message, code: err.code ?? null }));
    }
  });

  socket.on('close', (code) => {
    console.log(`[ws] disconnect peer=${peer.id.slice(0, 8)} code=${code}`);
    if (peer.room) {
      try {
        // По close-коду Room решает: удалить пира сразу (1000) или держать grace-период
        peer.room.onPeerSocketClose(peer, code);
      } catch (err) {
        console.error(`[ws] cleanup error: ${err.message}`);
      }
    }
  });
});

const start = async () => {
  await workerPool.start();
  server.listen(config.httpPort, config.listenIp, () => {
    console.log(`[media-server] signaling on ${config.listenIp}:${config.httpPort}`);
  });
};

if (require.main === module) {
  start().catch((err) => {
    console.error('[media-server] startup failed:', err);
    process.exit(1);
  });
}

module.exports = { app, server, wss, start };
