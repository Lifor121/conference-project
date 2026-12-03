const crypto = require('node:crypto');

class Peer {
  // Стабильный peerId с клиента позволяет опознать вернувшегося участника после обрыва
  constructor({ socket, id }) {
    this.id = id || crypto.randomUUID();
    this.socket = socket;
    this.room = null;
    this.displayName = null;
    this.joined = false;
    this.transports = new Map(); // transportId -> WebRtcTransport
    this.producers = new Map();  // producerId  -> Producer
    this.consumers = new Map();  // consumerId  -> Consumer
    this.closed = false;
    this.detached = false;
    this.detachNotified = false;
    this.detachTimer = null;
    this.detachNotifyTimer = null;
    // true, если сессию забрал новый сокет с тем же peerId (старый не должен чистить комнату)
    this.superseded = false;
    this.mediaStalledTicks = 0;
  }

  send(notification, data) {
    if (this.closed || this.socket.readyState !== this.socket.OPEN) return;
    this.socket.send(JSON.stringify({ notification, data }));
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.detachTimer);
    this.detachTimer = null;
    clearTimeout(this.detachNotifyTimer);
    this.detachNotifyTimer = null;
    this.detached = false;
    this.detachNotified = false;
    // joined/room сбрасываем: после close обработчики сокета и signaling
    // не должны ни чистить этого пира повторно, ни принимать его запросы
    this.joined = false;
    this.room = null;
    // закрытие транспорта закрывает и все producers/consumers на нём
    for (const transport of this.transports.values()) transport.close();
    this.transports.clear();
    this.producers.clear();
    this.consumers.clear();
  }
}

module.exports = { Peer };
