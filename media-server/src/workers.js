const os = require('node:os');
const mediasoup = require('mediasoup');
const config = require('./config');

class WorkerPool {
  constructor() {
    this.workers = [];
    this.nextIdx = 0;
  }

  async start() {
    // Один C++-воркер на ядро CPU, ограничиваем 4 для экономии памяти и портов
    const num = Math.min(os.cpus().length, 4);
    for (let i = 0; i < num; i++) {
      const worker = await mediasoup.createWorker({
        logLevel: config.mediasoup.worker.logLevel,
        logTags: config.mediasoup.worker.logTags,
      });

      // воркер умер — умираем сами, docker (restart: unless-stopped) поднимет
      worker.on('died', () => {
        console.error(`[mediasoup] worker pid=${worker.pid} died — завершаем процесс`);
        setTimeout(() => process.exit(1), 500);
      });

      // один WebRtcServer на воркер мультиплексирует все транспорты по ICE ufrag на одном порту
      worker.appData.webRtcServer = await worker.createWebRtcServer({
        listenInfos: config.mediasoup.listenInfos,
      });

      this.workers.push(worker);
      console.log(`[mediasoup] worker pid=${worker.pid} запущен (${i + 1}/${num})`);
    }
  }

  // роутеры комнат распределяем по воркерам round-robin
  next() {
    const worker = this.workers[this.nextIdx];
    this.nextIdx = (this.nextIdx + 1) % this.workers.length;
    return worker;
  }

  get size() {
    return this.workers.length;
  }

  close() {
    for (const worker of this.workers) {
      try {
        if (!worker.closed) worker.close();
      } catch {
        // воркер мог уже закрыться
      }
    }
    this.workers = [];
  }
}

const workerPool = new WorkerPool();

module.exports = { workerPool };
