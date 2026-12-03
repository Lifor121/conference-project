module.exports = {
  httpPort: parseInt(process.env.HTTP_PORT || '4443', 10),
  listenIp: process.env.LISTEN_IP || '0.0.0.0',
  backendUrl: process.env.BACKEND_URL || 'http://backend:8000',

  app: {
    maxPeersPerRoom: parseInt(process.env.MAX_PEERS_PER_ROOM || '50', 10),
    roomCloseDelayMs: parseInt(process.env.ROOM_CLOSE_DELAY_MS || '15000', 10),

    // Дублирующий JSON-ping для клиентского watchdog (браузер не отдаёт protocol-ping в JS)
    pingIntervalMs: parseInt(process.env.SIGNALING_PING_INTERVAL_MS || '5000', 10),

    mediaHealthIntervalMs: parseInt(process.env.MEDIA_HEALTH_INTERVAL_MS || '5000', 10),
    mediaStalledTicks: parseInt(process.env.MEDIA_STALLED_TICKS || '2', 10),

    // Grace-период при непреднамеренном обрыве (1006/4001): 30 с перекрывают возврат мобильной сети/Wi-Fi
    peerDetachGraceMs: parseInt(process.env.PEER_DETACH_GRACE_MS || '30000', 10),

    // Задержка перед рассылкой peerDetached: скрывает быстрые переподключения за 1–3 с
    peerDetachNotifyMs: parseInt(process.env.PEER_DETACH_NOTIFY_MS || '5000', 10),

    // TTL эфемерных TURN-кредов (обновляются при каждом join)
    turnCredTtlSec: parseInt(process.env.TURN_CRED_TTL_SEC || '21600', 10),
  },

  mediasoup: {
    worker: {
      rtcMinPort: parseInt(process.env.MEDIASOUP_RTC_MIN_PORT || '40000', 10),
      rtcMaxPort: parseInt(process.env.MEDIASOUP_RTC_MAX_PORT || '40100', 10),
      logLevel: 'warn',
      logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
    },

    webRtcTransport: {
      listenIps: [
        {
          ip: process.env.MEDIASOUP_LISTEN_IP || '0.0.0.0',
          announcedIp: process.env.MEDIASOUP_ANNOUNCED_IP || null,
        },
      ],
      enableUdp: true,
      enableTcp: false,
      preferUdp: true,
    },
  },
};
