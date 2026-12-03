const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const ortc = require('../node_modules/mediasoup/node/lib/ortc');

const { mediaCodecs } = require('../src/codecs');

const configPath = require.resolve('../src/config');
const ENV_KEYS = [
  'MEDIASOUP_LISTEN_IP',
  'MEDIASOUP_ANNOUNCED_IP',
  'MEDIASOUP_ENABLE_TCP',
  'MEDIASOUP_RTC_MIN_PORT',
  'MEDIASOUP_RTC_MAX_PORT',
  'MEDIASOUP_INITIAL_OUTGOING_BITRATE',
  'MEDIASOUP_MAX_INCOMING_BITRATE',
  'MEDIASOUP_MIN_OUTGOING_BITRATE',
  'STUN_URL',
  'TURN_URL',
  'TURN_STATIC_AUTH_SECRET',
];

const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));

function loadConfig(overrides = {}) {
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, overrides);
  delete require.cache[configPath];
  return require('../src/config');
}

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  delete require.cache[configPath];
});

describe('config', () => {
  it('использует listenInfos без deprecated полей и отключает TCP по умолчанию', () => {
    const cfg = loadConfig();
    assert.equal('rtcMinPort' in cfg.mediasoup.worker, false);
    assert.equal('rtcMaxPort' in cfg.mediasoup.worker, false);
    assert.equal('listenIps' in cfg.mediasoup.webRtcTransport, false);

    assert.deepEqual(cfg.mediasoup.listenInfos, [
      {
        protocol: 'udp',
        ip: '0.0.0.0',
        announcedAddress: undefined,
        portRange: { min: 40000, max: 40100 },
      },
    ]);
    assert.equal(cfg.mediasoup.webRtcTransport.enableUdp, true);
    assert.equal(cfg.mediasoup.webRtcTransport.enableTcp, false);
    assert.equal(cfg.mediasoup.webRtcTransport.preferUdp, true);
    assert.equal(cfg.mediasoup.webRtcTransport.initialAvailableOutgoingBitrate, 1_000_000);
    assert.equal(cfg.mediasoup.webRtcTransport.maxIncomingBitrate, 2_500_000);
    assert.equal(cfg.mediasoup.webRtcTransport.minimumAvailableOutgoingBitrate, 100_000);
    assert.deepEqual(cfg.ice, { stunUrl: '', turnUrl: '', turnStaticAuthSecret: '' });
  });

  it('добавляет tcp в listenInfos только при MEDIASOUP_ENABLE_TCP=true и читает ice из env', () => {
    const cfg = loadConfig({
      MEDIASOUP_LISTEN_IP: '10.0.0.5',
      MEDIASOUP_ANNOUNCED_IP: '203.0.113.10',
      MEDIASOUP_ENABLE_TCP: 'true',
      MEDIASOUP_RTC_MIN_PORT: '41000',
      MEDIASOUP_RTC_MAX_PORT: '41050',
      STUN_URL: 'stun:stun.example.com:3478',
      TURN_URL: 'turn:turn.example.com:3478',
      TURN_STATIC_AUTH_SECRET: 's3cr3t',
    });

    assert.equal(cfg.mediasoup.webRtcTransport.enableTcp, true);
    assert.deepEqual(cfg.mediasoup.listenInfos, [
      {
        protocol: 'udp',
        ip: '10.0.0.5',
        announcedAddress: '203.0.113.10',
        portRange: { min: 41000, max: 41050 },
      },
      {
        protocol: 'tcp',
        ip: '10.0.0.5',
        announcedAddress: '203.0.113.10',
        portRange: { min: 41000, max: 41050 },
      },
    ]);
    assert.deepEqual(cfg.ice, {
      stunUrl: 'stun:stun.example.com:3478',
      turnUrl: 'turn:turn.example.com:3478',
      turnStaticAuthSecret: 's3cr3t',
    });
  });

  it('нормализует пустой MEDIASOUP_ANNOUNCED_IP в undefined и ограничивает minOutgoingBitrate >= 30000', () => {
    const clamped = loadConfig({
      MEDIASOUP_ANNOUNCED_IP: '',
      MEDIASOUP_MIN_OUTGOING_BITRATE: '15000',
      MEDIASOUP_MAX_INCOMING_BITRATE: 'not-a-number',
      MEDIASOUP_INITIAL_OUTGOING_BITRATE: '',
    });
    assert.equal(clamped.mediasoup.listenInfos[0].announcedAddress, undefined);
    assert.equal(clamped.mediasoup.webRtcTransport.minimumAvailableOutgoingBitrate, 30_000);
    assert.equal(clamped.mediasoup.webRtcTransport.maxIncomingBitrate, 0);
    assert.equal(clamped.mediasoup.webRtcTransport.initialAvailableOutgoingBitrate, 1_000_000);

    const disabled = loadConfig({ MEDIASOUP_MIN_OUTGOING_BITRATE: '0' });
    assert.equal(disabled.mediasoup.webRtcTransport.minimumAvailableOutgoingBitrate, 0);
  });
});

describe('codecs', () => {
  it('содержит H.264 Main (4d0032) и запасной Constrained Baseline (42e01f) без конфликта PT', () => {
    const h264Entries = mediaCodecs.filter((c) => c.mimeType === 'video/H264');
    assert.equal(h264Entries.length, 2);
    assert.equal(h264Entries[0].parameters['profile-level-id'], '4d0032');
    assert.equal(h264Entries[1].parameters['profile-level-id'], '42e01f');
    assert.equal(h264Entries[1].parameters['packetization-mode'], 1);
    assert.equal(h264Entries[1].parameters['level-asymmetry-allowed'], 1);

    const caps = ortc.generateRouterRtpCapabilities(mediaCodecs);
    const routerH264 = caps.codecs.filter((c) => c.mimeType === 'video/H264');
    assert.equal(routerH264.length, 2);
    assert.notEqual(routerH264[0].preferredPayloadType, routerH264[1].preferredPayloadType);
    assert.equal(routerH264[0].parameters['profile-level-id'], '4d0032');
    assert.equal(routerH264[1].parameters['profile-level-id'], '42e01f');
  });
});
