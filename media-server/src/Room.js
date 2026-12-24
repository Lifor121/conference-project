const config = require('./config');
const { mediaCodecs } = require('./codecs');

class Room {
  constructor({ roomId, worker, maxPeers }) {
    this.id = roomId;
    this.worker = worker;
    this.maxPeers = maxPeers;
    this.router = null;
    this.peers = new Map(); // peerId -> Peer
    this.closed = false;
    this._initialized = false;
    this._closeTimer = null;
    this._routerPromise = null;
    this.onClosed = null;
  }

  // роутер создаётся один раз; повторные вызовы ждут тот же промис
  async init() {
    if (this.closed) throw new Error('Room closed');
    if (!this._routerPromise) {
      this._routerPromise = this.worker
        .createRouter({ mediaCodecs })
        .then((router) => {
          if (this.closed) {
            router.close();
            throw new Error('Room closed');
          }
          this.router = router;
          this._initialized = true;
          console.log(`[room ${this.id}] router создан (worker pid=${this.worker.pid})`);
          return router;
        })
        .catch((err) => {
          // сбрасываем промис при ошибке, чтобы не кэшировать отклонённый init
          this._routerPromise = null;
          throw err;
        });
    }
    return this._routerPromise;
  }

  get rtpCapabilities() {
    if (!this.router) throw new Error('Router not ready');
    return this.router.rtpCapabilities;
  }

  isFull() {
    return this.peers.size >= this.maxPeers;
  }

  addPeer(peer) {
    this.peers.set(peer.id, peer);
    peer.room = this;
    clearTimeout(this._closeTimer);
    console.log(`[room ${this.id}] +peer ${peer.displayName}, участников: ${this.peers.size}`);
  }

  findProducer(producerId) {
    for (const peer of this.peers.values()) {
      const producer = peer.producers.get(producerId);
      if (producer) return [peer, producer];
    }
    return null;
  }

  // Переносим живую медиа-сессию на новое соединение при возврате с тем же peerId:
  // остальные участники не видят peerClosed/newPeer, а старую вкладку рвём кодом 4000
  adoptSameIdPeer(peer) {
    const existing = this.peers.get(peer.id);
    if (!existing || existing === peer) return false;
    console.log(`[room ${this.id}] peer ${existing.displayName ?? existing.id.slice(0, 8)} вернулся на новом соединении — переносим медиа-сессию`);

    clearTimeout(existing.detachTimer);
    clearTimeout(existing.detachNotifyTimer);
    peer.transports = existing.transports;
    peer.producers = existing.producers;
    peer.consumers = existing.consumers;
    peer.displayName = existing.displayName;
    peer.joined = existing.joined;
    peer.mediaStalledTicks = 0;

    // листенеры чистки у producers/consumers захватили старый объект peer —
    // снимаем старые и вешаем на нового владельца
    for (const producer of peer.producers.values()) {
      producer.removeAllListeners('transportclose');
      producer.on('transportclose', () => peer.producers.delete(producer.id));
    }
    for (const consumer of peer.consumers.values()) {
      consumer.removeAllListeners('transportclose');
      consumer.removeAllListeners('producerclose');
      consumer.on('transportclose', () => peer.consumers.delete(consumer.id));
      consumer.on('producerclose', () => {
        peer.consumers.delete(consumer.id);
        peer.send('consumerClosed', { consumerId: consumer.id });
      });
    }

    // старый объект больше не сессия: его хендлеры (close/error сокета)
    // не должны трогать комнату
    existing.superseded = true;
    existing.joined = false;
    existing.room = null;
    existing.transports = new Map();
    existing.producers = new Map();
    existing.consumers = new Map();
    this.peers.set(peer.id, peer);
    peer.room = this;

    // peerResumed шлём только если наблюдатели успели получить peerDetached
    if (existing.detachNotified) {
      for (const other of this.peers.values()) {
        if (other.id !== peer.id) other.send('peerResumed', { peerId: peer.id });
      }
    }
    existing.detached = false;
    existing.detachNotified = false;

    // старый сокет мог ещё выглядеть живым (сеть клиента умерла раньше,
    // чем сервер это заметил) — закрываем с кодом 4000
    if (existing.socket.readyState === existing.socket.OPEN) {
      existing.socket.close(4000, 'replaced');
    }
    return true;
  }

  // Код 1000 — намеренный выход без grace-периода; остальные коды (1006/4001) — даём время на возврат
  onPeerSocketClose(peer, code = 1006) {
    if (this.closed) return;
    // сессия уже передана новому соединению (или пира уже нет) — не трогаем
    if (this.peers.get(peer.id) !== peer || peer.superseded) return;
    if (!peer.joined) {
      this.removePeer(peer.id); // не успел войти — держать нечего
      return;
    }
    if (code === 1000) {
      console.log(`[room ${this.id}] ${peer.displayName} вышел (close 1000) — убираем сразу`);
      this.removePeer(peer.id);
      return;
    }
    peer.detached = true;
    peer.detachNotified = false;
    clearTimeout(peer.detachTimer);
    peer.detachTimer = setTimeout(() => {
      if (this.closed || this.peers.get(peer.id) !== peer) return;
      console.log(`[room ${this.id}] ${peer.displayName} не вернулся за grace-период — закрываем сессию`);
      this.removePeer(peer.id);
    }, config.app.peerDetachGraceMs);
    // Откладываем peerDetached на peerDetachNotifyMs, чтобы быстрые реконнекты не мигали бейджем
    clearTimeout(peer.detachNotifyTimer);
    peer.detachNotifyTimer = setTimeout(() => {
      if (this.closed || this.peers.get(peer.id) !== peer || !peer.detached) return;
      peer.detachNotified = true;
      for (const other of this.peers.values()) {
        if (other.id !== peer.id) other.send('peerDetached', { peerId: peer.id });
      }
    }, config.app.peerDetachNotifyMs);
    console.log(`[room ${this.id}] связь с ${peer.displayName} потеряна (close ${code}) — ждём возвращения ${config.app.peerDetachGraceMs}мс`);
  }

  // Выявляем «частично живого» участника: signaling цел, но RTP с его активных producers не доходит (score=0)
  checkMediaHealth() {
    if (this.closed) return;
    for (const peer of this.peers.values()) {
      // detached-пир ждёт возвращения (уведомлять некого) — пропускаем
      if (!peer.joined || peer.closed || peer.detached) continue;

      // paused producers не шлют RTP по своей воле — не считаем их мёртвыми
      const active = [...peer.producers.values()].filter((p) => !p.paused && !p.closed);
      if (active.length === 0) {
        peer.mediaStalledTicks = 0;
        continue;
      }

      // score: [{ ssrc, score }]; 0 или пустой список — входящего RTP нет.
      // Достаточно одного живого producer, чтобы участник считался здоровым
      const anyAlive = active.some((p) => (p.score ?? []).some((s) => s.score > 0));
      if (anyAlive) {
        peer.mediaStalledTicks = 0;
        continue;
      }

      peer.mediaStalledTicks += 1;
      if (peer.mediaStalledTicks >= config.app.mediaStalledTicks) {
        // сбрасываем: следующая порция уведомлений — не раньше, чем через
        // ещё mediaStalledTicks интервалов (защита от спама)
        peer.mediaStalledTicks = 0;
        console.warn(
          `[room ${this.id}] у ${peer.displayName} не приходит исходящее медиа — mediaStalled`,
        );
        peer.send('mediaStalled', {
          producers: active.map((p) => ({ producerId: p.id, kind: p.kind, source: p.appData.source })),
        });
      }
    }
  }

  removePeer(peerId) {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    clearTimeout(peer.detachTimer);
    peer.detachTimer = null;
    clearTimeout(peer.detachNotifyTimer);
    peer.detachNotifyTimer = null;
    this.peers.delete(peerId);
    peer.close();
    for (const other of this.peers.values()) other.send('peerClosed', { peerId });
    console.log(`[room ${this.id}] -peer ${peer.displayName}, осталось: ${this.peers.size}`);
    if (this.peers.size === 0) this.scheduleClose();
  }

  scheduleClose() {
    if (this.closed || this.peers.size > 0) return;
    clearTimeout(this._closeTimer);
    this._closeTimer = setTimeout(() => {
      if (!this.closed && this.peers.size === 0) this.close();
    }, config.app.roomCloseDelayMs);
  }

  broadcast(notification, data) {
    if (this.closed) return 0;
    let delivered = 0;
    for (const peer of this.peers.values()) {
      if (!peer.joined || peer.closed) continue;
      if (peer.socket?.readyState !== peer.socket?.OPEN) continue;
      peer.send(notification, data);
      delivered += 1;
    }
    return delivered;
  }

  close(options = {}) {
    if (this.closed) return;
    const { notifyBackend = true } = options || {};
    this.closed = true;
    clearTimeout(this._closeTimer);
    this._closeTimer = null;
    for (const peer of this.peers.values()) peer.close();
    this.peers.clear();
    if (this.router) this.router.close();
    console.log(`[room ${this.id}] закрыта`);
    this.onClosed?.({ notifyBackend: Boolean(this._initialized && notifyBackend) });
  }
}

module.exports = { Room };
