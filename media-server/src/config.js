function parsePositiveInt(raw, fallback) {
  const n = parseInt(raw || String(fallback), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

const mediasoupListenIp = process.env.MEDIASOUP_LISTEN_IP || '0.0.0.0';
const mediasoupAnnouncedAddress = process.env.MEDIASOUP_ANNOUNCED_IP || undefined;
const mediasoupEnableTcp = process.env.MEDIASOUP_ENABLE_TCP === 'true';
const mediasoupPortRange = {
  min: parseInt(process.env.MEDIASOUP_RTC_MIN_PORT || '40000', 10),
  max: parseInt(process.env.MEDIASOUP_RTC_MAX_PORT || '40100', 10),
};
const minOutgoingBitrate = parsePositiveInt(process.env.MEDIASOUP_MIN_OUTGOING_BITRATE, 100_000);

module.exports = {
  httpPort: parseInt(process.env.HTTP_PORT || '4443', 10),
  listenIp: process.env.LISTEN_IP || '0.0.0.0',
  backendUrl: process.env.BACKEND_URL || 'http://backend:8000',
  internalApiSecret: process.env.INTERNAL_API_SECRET || '',

  ice: {
    stunUrl: process.env.STUN_URL || '',
    turnUrl: process.env.TURN_URL || '',
    turnStaticAuthSecret: process.env.TURN_STATIC_AUTH_SECRET || '',
  },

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
      logLevel: 'warn',
      logTags: ['info', 'ice', 'dtls', 'rtp', 'srtp', 'rtcp'],
    },

    // общий порт-диапазон на один WebRtcServer на воркер (до 4 портов из 40000-40100/udp);
    // TCP выключен по умолчанию, т.к. compose и VPS-файрвол пробрасывают только 40000-40100/udp
    listenInfos: [
      {
        protocol: 'udp',
        ip: mediasoupListenIp,
        announcedAddress: mediasoupAnnouncedAddress,
        portRange: mediasoupPortRange,
      },
      ...(mediasoupEnableTcp
        ? [{
            protocol: 'tcp',
            ip: mediasoupListenIp,
            announcedAddress: mediasoupAnnouncedAddress,
            portRange: mediasoupPortRange,
          }]
        : []),
    ],

    webRtcTransport: {
      enableUdp: true,
      enableTcp: mediasoupEnableTcp,
      preferUdp: true,
      initialAvailableOutgoingBitrate: parsePositiveInt(
        process.env.MEDIASOUP_INITIAL_OUTGOING_BITRATE,
        1_000_000,
      ),
      maxIncomingBitrate: parsePositiveInt(process.env.MEDIASOUP_MAX_INCOMING_BITRATE, 2_500_000),
      // mediasoup требует minimumAvailableOutgoingBitrate >= 30000 или 0 (без лимита)
      minimumAvailableOutgoingBitrate: minOutgoingBitrate > 0 ? Math.max(minOutgoingBitrate, 30_000) : 0,
    },
  },
};
