const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const { WebSocket } = require('ws');

process.env.SIGNALING_PING_INTERVAL_MS = '35';
process.env.MEDIA_HEALTH_INTERVAL_MS = '60000';

const { app, server, wss } = require('../src/index');

let baseUrl;
let wsBaseUrl;
const openSockets = [];

before(async () => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  baseUrl = `http://127.0.0.1:${port}`;
  wsBaseUrl = `ws://127.0.0.1:${port}/ws`;
});

after(async () => {
  for (const ws of openSockets) {
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.terminate();
    }
  }
  await new Promise((resolve) => wss.close(() => server.close(resolve)));
});

function openWs(query) {
  const ws = new WebSocket(`${wsBaseUrl}${query}`);
  openSockets.push(ws);
  const messages = [];
  ws.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  const closed = new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString() }));
  });
  return { ws, messages, closed };
}

function invokeAppStats(remoteAddress, headers = {}) {
  return new Promise((resolve) => {
    const req = new http.IncomingMessage(Object.assign(new EventEmitter(), { remoteAddress }));
    req.method = 'GET';
    req.url = '/stats';
    req.headers = headers;

    let statusCode = 200;
    let body = '';
    const res = new http.ServerResponse(req);
    res.writeHead = (code) => {
      statusCode = code;
      return res;
    };
    Object.defineProperty(res, 'statusCode', {
      get() { return statusCode; },
      set(v) { statusCode = v; },
    });
    res.setHeader = () => {};
    res.getHeader = () => undefined;
    res.end = (chunk) => {
      if (chunk) body += chunk.toString();
      resolve({ statusCode, json: JSON.parse(body) });
    };

    app(req, res);
  });
}

describe('index HTTP & WebSocket signaling (M1 #8, M4 #2, M4 #3)', () => {
  it('GET /health отвечает 200', async () => {
    const res = await fetch(`${baseUrl}/health`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok', service: 'media-server' });
  });

  it('GET /stats разрешён с loopback и возвращает 403 для внешних адресов даже с X-Forwarded-For', async () => {
    const okRes = await fetch(`${baseUrl}/stats`);
    assert.equal(okRes.status, 200);
    assert.deepEqual(await okRes.json(), { workers: 0, rooms: [] });

    const ipv6Loopback = await invokeAppStats('::1');
    assert.equal(ipv6Loopback.statusCode, 200);

    const external = await invokeAppStats('10.20.30.40', { 'x-forwarded-for': '127.0.0.1' });
    assert.equal(external.statusCode, 403);
    assert.deepEqual(external.json, { error: 'Forbidden' });
  });

  it('отклоняет WS без roomId уведомлением error и кодом закрытия 4002', async () => {
    const { messages, closed } = openWs('');
    const info = await closed;
    assert.equal(info.code, 4002);
    assert.equal(info.reason, 'roomId query param is required');
    assert.deepEqual(messages, [{ notification: 'error', data: { message: 'roomId query param is required' } }]);
  });

  it('отклоняет WS с невалидным peerId уведомлением error и кодом закрытия 4002', async () => {
    const { messages, closed } = openWs('?roomId=room-1&peerId=bad');
    const info = await closed;
    assert.equal(info.code, 4002);
    assert.equal(info.reason, 'Invalid peerId');
    assert.deepEqual(messages, [{ notification: 'error', data: { message: 'Invalid peerId' } }]);
  });

  it('отклоняет WS с пустым peerId= уведомлением error и кодом закрытия 4002', async () => {
    const { ws, messages, closed } = openWs('?roomId=room-1&peerId=');
    let timer;
    ws.once('open', () => {
      timer = setTimeout(() => ws.close(1000), 100);
    });
    const info = await closed.finally(() => clearTimeout(timer));
    assert.equal(info.code, 4002);
    assert.equal(info.reason, 'Invalid peerId');
    assert.deepEqual(messages, [{ notification: 'error', data: { message: 'Invalid peerId' } }]);
  });

  it('отправляет pre-join ping и отвечает ошибкой на неизвестный метод', async () => {
    const { ws, messages } = openWs('?roomId=room-1&peerId=valid_peer_123');
    await new Promise((resolve, reject) => {
      ws.once('open', resolve);
      ws.once('error', reject);
    });

    ws.send(JSON.stringify({ id: 7, method: 'unknownMethod', data: {} }));
    await new Promise((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('timeout waiting ping & reply')), 1500);
      const iv = setInterval(() => {
        const hasReply = messages.some((m) => m.id === 7 && m.ok === false);
        const hasPing = messages.some((m) => m.notification === 'ping');
        if (hasReply && hasPing) {
          clearTimeout(deadline);
          clearInterval(iv);
          resolve();
        }
      }, 15);
    });

    const reply = messages.find((m) => m.id === 7);
    assert.equal(reply.error, 'Unknown method: unknownMethod');
    ws.close(1000);
  });
});
