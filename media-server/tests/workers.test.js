const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const os = require('node:os');
const mediasoup = require('mediasoup');

const config = require('../src/config');
const workersPath = require.resolve('../src/workers');
const origCreateWorker = mediasoup.createWorker;

afterEach(() => {
  mediasoup.createWorker = origCreateWorker;
  delete require.cache[workersPath];
});

describe('workerPool', () => {
  it('создаёт WebRtcServer на каждом воркере с listenInfos и без deprecated rtcMinPort/rtcMaxPort', async () => {
    const workerCalls = [];
    const serverCalls = [];
    let pid = 1000;

    mediasoup.createWorker = async (opts) => {
      workerCalls.push(opts);
      const worker = new EventEmitter();
      worker.pid = ++pid;
      worker.appData = {};
      worker.createWebRtcServer = async (serverOpts) => {
        serverCalls.push({ pid: worker.pid, serverOpts });
        return { id: `wrs-${worker.pid}` };
      };
      return worker;
    };

    delete require.cache[workersPath];
    const { workerPool } = require('../src/workers');
    await workerPool.start();

    const expectedCount = Math.min(os.cpus().length, 4);
    assert.equal(workerPool.size, expectedCount);
    assert.equal(workerCalls.length, expectedCount);

    for (const opts of workerCalls) {
      assert.equal('rtcMinPort' in opts, false);
      assert.equal('rtcMaxPort' in opts, false);
      assert.equal(opts.logLevel, config.mediasoup.worker.logLevel);
      assert.deepEqual(opts.logTags, config.mediasoup.worker.logTags);
    }

    assert.equal(serverCalls.length, expectedCount);
    for (const call of serverCalls) {
      assert.deepEqual(call.serverOpts, { listenInfos: config.mediasoup.listenInfos });
    }

    const first = workerPool.next();
    assert.equal(first.appData.webRtcServer.id, 'wrs-1001');
    for (let i = 1; i < expectedCount; i++) workerPool.next();
    assert.equal(workerPool.next(), first);
  });

  it('пробрасывает ошибку при сбое createWebRtcServer', async () => {
    mediasoup.createWorker = async () => {
      const worker = new EventEmitter();
      worker.pid = 2001;
      worker.appData = {};
      worker.createWebRtcServer = async () => {
        throw new Error('port bind failed');
      };
      return worker;
    };

    delete require.cache[workersPath];
    const { workerPool } = require('../src/workers');
    await assert.rejects(() => workerPool.start(), { message: 'port bind failed' });
  });
});
