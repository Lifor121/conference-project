import { describe, it, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

// Минимальный синхронный/микрозадачный раннер React-хуков для поведенческих тестов useRoom
function createHookHarness() {
  let stateSlots = []
  let refSlots = []
  let callbackSlots = []
  let effectSlots = []
  let cursor = { state: 0, ref: 0, callback: 0, effect: 0 }
  let renderFn = null
  let latestResult = null
  let mounted = false
  let scheduled = false

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  function runRender() {
    if (!mounted) return
    scheduled = false
    cursor = { state: 0, ref: 0, callback: 0, effect: 0 }
    latestResult = renderFn()
    for (const slot of effectSlots) {
      if (slot.pending) {
        slot.pending = false
        slot.cleanup?.()
        slot.cleanup = slot.fn() ?? null
      }
    }
  }

  function scheduleRender() {
    if (!mounted || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      if (mounted && scheduled) runRender()
    })
  }

  const reactMock = {
    useState(initial) {
      const idx = cursor.state++
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(stateSlots[idx]) : updater
        if (!Object.is(stateSlots[idx], next)) {
          stateSlots[idx] = next
          scheduleRender()
        }
      }
      return [stateSlots[idx], setState]
    },
    useRef(initial) {
      const idx = cursor.ref++
      if (!(idx in refSlots)) {
        refSlots[idx] = { current: initial }
      }
      return refSlots[idx]
    },
    useCallback(fn, deps) {
      const idx = cursor.callback++
      const prev = callbackSlots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        callbackSlots[idx] = { fn, deps }
      }
      return callbackSlots[idx].fn
    },
    useEffect(fn, deps) {
      const idx = cursor.effect++
      const prev = effectSlots[idx]
      if (!prev) {
        effectSlots[idx] = { fn, deps, pending: true, cleanup: null }
      } else if (depsChanged(prev.deps, deps)) {
        prev.fn = fn
        prev.deps = deps
        prev.pending = true
      }
    },
  }

  async function flush(ticks = 35) {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve()
    }
  }

  function mount(fn) {
    stateSlots = []
    refSlots = []
    callbackSlots = []
    effectSlots = []
    renderFn = fn
    mounted = true
    runRender()
    return {
      get current() {
        return latestResult
      },
      rerender: runRender,
      flush,
      unmount() {
        mounted = false
        scheduled = false
        for (const slot of effectSlots) {
          slot.cleanup?.()
          slot.cleanup = null
        }
      },
    }
  }

  function mountEffectOnlyKeepRefs(fn) {
    // Эмулирует React 19 StrictMode: refs/state сохраняются, но эффекты перезапускаются
    mounted = true
    renderFn = fn
    for (const slot of effectSlots) {
      slot.pending = true
    }
    runRender()
  }

  function unmountEffectsOnly() {
    mounted = false
    scheduled = false
    for (const slot of effectSlots) {
      slot.cleanup?.()
      slot.cleanup = null
    }
  }

  return { reactMock, mount, mountEffectOnlyKeepRefs, unmountEffectsOnly, flush }
}

class FakeTrack {
  constructor(kind, id = `${kind}-${++FakeTrack.seq}`) {
    this.kind = kind
    this.id = id
    this.readyState = 'live'
    this.enabled = true
    this.constraintsCalls = []
    this.stopped = false
  }
  stop() {
    this.stopped = true
    this.readyState = 'ended'
  }
  async applyConstraints(c) {
    this.constraintsCalls.push(c)
  }
}
FakeTrack.seq = 0

class FakeStream {
  constructor(tracks) {
    this._tracks = tracks
  }
  getAudioTracks() {
    return this._tracks.filter((t) => t.kind === 'audio')
  }
  getVideoTracks() {
    return this._tracks.filter((t) => t.kind === 'video')
  }
  getTracks() {
    return this._tracks
  }
}

class FakeProducer extends EventTarget {
  constructor({ id, track, stopTracks = true, appData = {} }) {
    super()
    this.id = id
    this.track = track
    this._stopTracks = stopTracks
    this.appData = appData
    this.closed = false
    this.paused = !track.enabled
    this.pauseCalls = 0
    this.resumeCalls = 0
    this.replacedTracks = []
  }
  on(event, fn) {
    this.addEventListener(event, (e) => fn(e.detail))
  }
  emit(event, detail) {
    this.dispatchEvent(new CustomEvent(event, { detail }))
  }
  pause() {
    this.pauseCalls += 1
    this.paused = true
    if (this.track) this.track.enabled = false
  }
  resume() {
    this.resumeCalls += 1
    this.paused = false
    if (this.track) this.track.enabled = true
  }
  async replaceTrack({ track }) {
    this.replacedTracks.push(track)
    this.track = track
  }
  close() {
    if (this.closed) return
    this.closed = true
    if (this._stopTracks) this.track?.stop()
  }
}

class FakeConsumer extends EventTarget {
  constructor({ id, producerId, kind, track }) {
    super()
    this.id = id
    this.producerId = producerId
    this.kind = kind
    this.track = track
    this.closed = false
    this.paused = false
    this.pauseCalls = 0
    this.resumeCalls = 0
  }
  on(event, fn) {
    this.addEventListener(event, (e) => fn(e.detail))
  }
  pause() {
    this.pauseCalls += 1
    this.paused = true
    if (this.track) this.track.enabled = false
  }
  resume() {
    this.resumeCalls += 1
    this.paused = false
    if (this.track) this.track.enabled = true
  }
  close() {
    if (this.closed) return
    this.closed = true
  }
}

class FakeTransport extends EventTarget {
  constructor({ id, direction, iceServers }, onProduce, onConsume) {
    super()
    this.id = id
    this.direction = direction
    this.iceServers = iceServers
    this.closed = false
    this.connectionState = 'connected'
    this._onProduce = onProduce
    this._onConsume = onConsume
    this.producers = []
    this.consumers = []
    this.restartIceCalls = 0
  }
  on(event, fn) {
    this.addEventListener(event, (e) => fn(e.detail))
  }
  off(event, fn) {
    this.removeEventListener(event, fn)
  }
  async produce(options) {
    const p = await this._onProduce(this, options)
    this.producers.push(p)
    return p
  }
  async consume(options) {
    const c = await this._onConsume(this, options)
    this.consumers.push(c)
    return c
  }
  async restartIce() {
    this.restartIceCalls += 1
  }
  close() {
    if (this.closed) return
    this.closed = true
    for (const p of this.producers) p.close()
    for (const c of this.consumers) c.close()
  }
}

// Управляемые заглушки модулей, перенастраиваемые в каждом тесте
let testEnv = {}
const harness = createHookHarness()

mock.module('react', { exports: harness.reactMock })

mock.module('mediasoup-client', {
  exports: {
    Device: class MockDevice {
      constructor() {
        this.rtpCapabilities = { codecs: [] }
        testEnv.lastDevice = this
      }
      async load() {}
      createSendTransport(...args) {
        testEnv.sendTransportArgs.push(args)
        const t = new FakeTransport(
          { ...args[0], direction: 'send' },
          (tr, opts) => testEnv.onProduce(tr, opts),
          (tr, opts) => testEnv.onConsume(tr, opts),
        )
        testEnv.sendTransports.push(t)
        return t
      }
      createRecvTransport(...args) {
        testEnv.recvTransportArgs.push(args)
        const t = new FakeTransport(
          { ...args[0], direction: 'recv' },
          (tr, opts) => testEnv.onProduce(tr, opts),
          (tr, opts) => testEnv.onConsume(tr, opts),
        )
        testEnv.recvTransports.push(t)
        return t
      }
    },
  },
})

mock.module('../src/signaling/SignalingClient.js', {
  exports: {
    SignalingClient: class MockSignalingClient {
      constructor(opts) {
        this.opts = opts
        this.terminal = false
        this.closed = false
        this.requests = []
        testEnv.signalingInstances.push(this)
        queueMicrotask(() => {
          if (!this.closed) opts.onOpen?.()
        })
      }
      async request(method, data) {
        this.requests.push({ method, data })
        return testEnv.onSignalingRequest(method, data, this)
      }
      close() {
        this.closed = true
        this.terminal = true
      }
    },
  },
})

mock.module('../src/audio/deepFilterNet.js', {
  exports: {
    createDeepFilterPipeline: async (rawTrack, options) => {
      if (testEnv.onCreatePipeline) {
        return testEnv.onCreatePipeline(rawTrack, options)
      }
      const processedTrack = new FakeTrack('audio', `proc-${rawTrack.id}`)
      const p = {
        rawTrack,
        track: processedTrack,
        cleanedUp: false,
        setEnabledCalls: [],
        setEnabled(v) {
          this.setEnabledCalls.push(v)
        },
        async setLevel() {},
        cleanup() {
          this.cleanedUp = true
          processedTrack.stop()
        },
      }
      testEnv.pipelines.push(p)
      return p
    },
    getSavedDeepFilterEnabled: () => testEnv.savedDeepFilter ?? false,
    setSavedDeepFilterEnabled: (v) => { testEnv.savedDeepFilter = v },
    getSavedAttenuationDb: () => 25,
    setSavedAttenuationDb: () => {},
  },
})

function resetEnv() {
  let prodSeq = 0
  let consSeq = 0
  let trSeq = 0
  const storage = new Map()
  const localMap = new Map()

  const win = new EventTarget()
  win.navigation = new EventTarget()
  globalThis.window = win
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    configurable: true,
  })
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => localMap.get(k) ?? null,
      setItem: (k, v) => localMap.set(k, String(v)),
    },
    configurable: true,
  })

  testEnv = {
    win,
    signalingInstances: [],
    sendTransportArgs: [],
    recvTransportArgs: [],
    sendTransports: [],
    recvTransports: [],
    pipelines: [],
    savedDeepFilter: false,
    onCreatePipeline: null,
    getUserMediaCalls: [],
    getDisplayMediaCalls: [],
    onGetUserMedia: async (constraints) => {
      const tracks = []
      if (constraints.audio) tracks.push(new FakeTrack('audio'))
      if (constraints.video) tracks.push(new FakeTrack('video'))
      return new FakeStream(tracks)
    },
    onGetDisplayMedia: async () => new FakeStream([new FakeTrack('video', 'screen-track')]),
    onProduce: async (_tr, opts) => new FakeProducer({
      id: `prod-${++prodSeq}`,
      track: opts.track,
      stopTracks: opts.stopTracks ?? true,
      appData: opts.appData,
    }),
    onConsume: async (_tr, opts) => new FakeConsumer({
      id: opts.id,
      producerId: opts.producerId,
      kind: opts.kind,
      track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
    }),
    onSignalingRequest: async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [{ urls: 'stun:stun.example.test:3478' }],
          rtpCapabilities: { codecs: [] },
          peers: [],
        }
      }
      if (method === 'createWebRtcTransport') {
        return {
          id: `tr-${++trSeq}-${data.direction}`,
          iceParameters: {},
          iceCandidates: [],
          dtlsParameters: {},
        }
      }
      if (method === 'consume') {
        return {
          id: `cons-${++consSeq}`,
          producerId: data.producerId,
          peerId: 'remote-1',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    },
  }

  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0 (X11; Linux x86_64)',
      maxTouchPoints: 0,
      mediaDevices: {
        getUserMedia: (c) => {
          testEnv.getUserMediaCalls.push(c)
          return testEnv.onGetUserMedia(c)
        },
        getDisplayMedia: (c) => {
          testEnv.getDisplayMediaCalls.push(c)
          return testEnv.onGetDisplayMedia(c)
        },
      },
    },
    configurable: true,
    writable: true,
  })
}

const { useRoom } = await import('../src/room/useRoom.js')

describe('useRoom', () => {
  beforeEach(() => {
    resetEnv()
  })

  it('passes iceServers inside single TransportOptions object for send and recv transports (M5 #1)', async (t) => {
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [{ urls: 'turn:turn.example.test:3478', username: 'u', credential: 'p' }],
          rtpCapabilities: { codecs: [] },
          peers: [{
            id: 'peer-2',
            displayName: 'Bob',
            producers: [{ producerId: 'rem-prod-1', paused: false }],
          }],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: 'cons-1',
          producerId: data.producerId,
          peerId: 'peer-2',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      stream: new FakeStream([new FakeTrack('audio'), new FakeTrack('video')]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    assert.equal(testEnv.sendTransportArgs.length, 1)
    assert.equal(testEnv.sendTransportArgs[0].length, 1)
    assert.deepEqual(testEnv.sendTransportArgs[0][0].iceServers, [
      { urls: 'turn:turn.example.test:3478', username: 'u', credential: 'p' },
    ])

    assert.equal(testEnv.recvTransportArgs.length, 1)
    assert.equal(testEnv.recvTransportArgs[0].length, 1)
    assert.deepEqual(testEnv.recvTransportArgs[0][0].iceServers, [
      { urls: 'turn:turn.example.test:3478', username: 'u', credential: 'p' },
    ])
  })

  it('stopScreenShare closes local producer immediately and sends closeProducer (M5 #2)', async (t) => {
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    await hook.current.toggleScreenShare()
    await hook.flush(5)
    assert.equal(hook.current.screenEnabled, true)
    assert.ok(hook.current.localScreenTrack)

    const screenProducer = testEnv.sendTransports[0].producers[0]
    let rejectClose
    const origHandler = testEnv.onSignalingRequest
    testEnv.onSignalingRequest = (method, data, sig) => {
      if (method === 'closeProducer') {
        return new Promise((_res, rej) => { rejectClose = rej })
      }
      return origHandler(method, data, sig)
    }

    const stopPromise = hook.current.toggleScreenShare()
    await Promise.resolve()

    // Локальный продюсер и UI сбрасываются синхронно, не дожидаясь ответа closeProducer
    assert.equal(screenProducer.closed, true)
    assert.equal(screenProducer.track.stopped, true)
    assert.equal(hook.current.screenEnabled, false)
    assert.equal(hook.current.localScreenTrack, null)

    rejectClose(new Error('network error'))
    await stopPromise

    const sig = testEnv.signalingInstances[0]
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === screenProducer.id))
    assert.ok(!sig.requests.some((r) => r.method === 'pauseProducer' && r.data.producerId === screenProducer.id))
  })

  it('full re-join resets screenEnabled/localScreenTrack and preserves active webcam tracks (M5 #3)', async (t) => {
    const audioTrack = new FakeTrack('audio', 'mic-1')
    const videoTrack = new FakeTrack('video', 'cam-1')
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      stream: new FakeStream([audioTrack, videoTrack]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    await hook.current.toggleScreenShare()
    await hook.flush(5)
    assert.equal(hook.current.screenEnabled, true)
    const screenProducer = testEnv.sendTransports[0].producers.find((p) => p.appData.source === 'screen')

    // Триггерим полный re-join через уведомление mediaStalled
    testEnv.signalingInstances[0].opts.onNotification('mediaStalled', {})
    await hook.flush(15)

    assert.equal(hook.current.screenEnabled, false)
    assert.equal(hook.current.localScreenTrack, null)
    assert.equal(screenProducer.closed, true)
    assert.equal(screenProducer.track.stopped, true)
    // Webcam-треки не были убиты sendTransport.close() благодаря stopTracks: false
    assert.equal(audioTrack.stopped, false)
    assert.equal(videoTrack.stopped, false)
    assert.equal(testEnv.sendTransports.length, 2)
  })

  it('trackended cleans up webcam producers/tracks and allows toggle recovery, and routes screen trackended to closeProducer (M5 #4)', async (t) => {
    const audioTrack = new FakeTrack('audio', 'mic-1')
    const videoTrack = new FakeTrack('video', 'cam-1')
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      stream: new FakeStream([audioTrack, videoTrack]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    await hook.current.toggleScreenShare()
    await hook.flush(5)

    const [audioProd, videoProd, screenProd] = testEnv.sendTransports[0].producers
    const sig = testEnv.signalingInstances[0]

    // Эмулируем нажатие «Остановить показ» для screen:video
    screenProd.emit('trackended')
    await hook.flush(5)
    assert.equal(hook.current.screenEnabled, false)
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === screenProd.id))
    assert.ok(!sig.requests.some((r) => r.method === 'pauseProducer' && r.data.producerId === screenProd.id))

    // Эмулируем отключение микрофона и камеры
    audioProd.emit('trackended')
    videoProd.emit('trackended')
    await hook.flush(5)

    assert.equal(audioProd.closed, true)
    assert.equal(videoProd.closed, true)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(audioTrack.stopped, true)
    assert.equal(videoTrack.stopped, true)
    assert.equal(hook.current.audioEnabled, false)
    assert.equal(hook.current.videoEnabled, false)
    assert.equal(hook.current.localAudioTrack, null)
    assert.equal(hook.current.localVideoTrack, null)
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === audioProd.id))
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === videoProd.id))

    // Повторное включение должно заново вызвать getUserMedia + produce(), а не resume()
    await hook.current.toggleAudio()
    await hook.current.toggleVideo()
    await hook.flush(5)
    assert.equal(audioProd.resumeCalls, 0)
    assert.equal(videoProd.resumeCalls, 0)
    assert.equal(hook.current.audioEnabled, true)
    assert.equal(hook.current.videoEnabled, true)
    assert.equal(testEnv.getUserMediaCalls.length, 2)
  })

  it('pagehide preserves grace without Navigation API and distinguishes reload vs tab close with Navigation API (M5 #5)', async (t) => {
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }

    // 1. Firefox / Safari (window.navigation отсутствует)
    delete testEnv.win.navigation
    let hook = harness.mount(() => useRoom({ session }))
    await hook.flush(5)
    let sig = testEnv.signalingInstances[0]
    testEnv.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
    assert.equal(sig.closed, false)
    hook.unmount()

    // 2. Chrome с window.navigation
    resetEnv()
    hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush(5)
    sig = testEnv.signalingInstances[0]

    // F5 (reload) -> сессия сохраняется на grace
    testEnv.win.navigation.dispatchEvent(Object.assign(new Event('navigate'), { navigationType: 'reload' }))
    testEnv.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
    assert.equal(sig.closed, false)

    // Последующая отмена (navigateerror) или push-навигация -> закрываем при pagehide
    testEnv.win.navigation.dispatchEvent(new Event('navigateerror'))
    testEnv.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: true }))
    assert.equal(sig.closed, false) // bfcache не закрывает

    testEnv.win.dispatchEvent(Object.assign(new Event('pagehide'), { persisted: false }))
    assert.equal(sig.closed, true)
  })

  it('toggleDeepFilter applies noiseSuppression constraint and initial muted publish pauses producers locally (M5 #6)', async (t) => {
    const audioTrack = new FakeTrack('audio', 'mic-1')
    const videoTrack = new FakeTrack('video', 'cam-1')
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      deepFilterEnabled: false,
      stream: new FakeStream([audioTrack, videoTrack]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const [audioProd, videoProd] = testEnv.sendTransports[0].producers
    assert.equal(audioProd.paused, true)
    assert.equal(videoProd.paused, true)
    assert.ok(audioProd.pauseCalls >= 1)
    assert.ok(videoProd.pauseCalls >= 1)

    const sig = testEnv.signalingInstances[0]
    assert.ok(sig.requests.some((r) => r.method === 'pauseProducer' && r.data.producerId === audioProd.id))
    assert.ok(sig.requests.some((r) => r.method === 'pauseProducer' && r.data.producerId === videoProd.id))

    hook.current.toggleDeepFilter()
    assert.deepEqual(audioTrack.constraintsCalls.at(-1), { noiseSuppression: false })
    hook.current.toggleDeepFilter()
    assert.deepEqual(audioTrack.constraintsCalls.at(-1), { noiseSuppression: true })
  })

  it('cleans up orphan producer if sendTransport.produce resolves after timeout (M5 #6)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    let resolveLateProduce
    const lateProducer = new FakeProducer({
      id: 'orphan-prod-1',
      track: new FakeTrack('video'),
      stopTracks: false,
      appData: { source: 'webcam' },
    })
    testEnv.onProduce = () => new Promise((res) => { resolveLateProduce = res })

    const togglePromise = hook.current.toggleVideo()
    await Promise.resolve()
    await Promise.resolve()

    // Таймаут 15с срабатывает раньше produce()
    t.mock.timers.tick(15001)
    await togglePromise
    assert.equal(hook.current.videoEnabled, false)

    // Позднее разрешение produce() должно закрыть потерянный Producer локально и на сервере
    resolveLateProduce(lateProducer)
    await hook.flush(5)

    assert.equal(lateProducer.closed, true)
    const sig = testEnv.signalingInstances[0]
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === 'orphan-prod-1'))
  })

  it('aborts consumeProducer cleanly on unmount and diffs reconcilePeers paused state accurately (M5 #6)', async (t) => {
    // 1. Аборт consumeProducer после transport.consume при размонтировании
    let resolveConsume
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [{ id: 'peer-2', displayName: 'Bob', producers: [{ producerId: 'rp-1', paused: false }] }],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: 'c-abort',
          producerId: data.producerId,
          peerId: 'peer-2',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }
    const orphanConsumer = new FakeConsumer({
      id: 'c-abort',
      producerId: 'rp-1',
      kind: 'video',
      track: new FakeTrack('video'),
    })
    testEnv.onConsume = () => new Promise((res) => { resolveConsume = res })

    const session = { roomId: 'r1', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    let hook = harness.mount(() => useRoom({ session }))
    await hook.flush()
    hook.unmount()

    resolveConsume(orphanConsumer)
    await hook.flush()
    assert.equal(orphanConsumer.closed, true)

    // 2. reconcilePeers не шлёт лишний resumeConsumer и корректно резюмит изначально paused consumer
    resetEnv()
    const consumersByProd = new Map()
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind),
      })
      consumersByProd.set(opts.producerId, c)
      return c
    }
    let joinCount = 0
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        joinCount += 1
        if (joinCount === 1) {
          return {
            resumed: false,
            iceServers: [],
            rtpCapabilities: { codecs: [] },
            peers: [{
              id: 'peer-2',
              displayName: 'Bob',
              producers: [
                { producerId: 'p-live', paused: false },
                { producerId: 'p-muted', paused: true },
              ],
            }],
          }
        }
        // На resume: p-live остался unpaused, а p-muted включился, пока мы были оффлайн
        return {
          resumed: true,
          transports: [{ id: 'tr-recv' }],
          iceServers: [],
          peers: [{
            id: 'peer-2',
            displayName: 'Bob',
            producers: [
              { producerId: 'p-live', paused: false },
              { producerId: 'p-muted', paused: false },
            ],
          }],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: 'peer-2',
          kind: data.producerId === 'p-live' ? 'video' : 'audio',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: data.producerId === 'p-muted',
        }
      }
      return {}
    }

    hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const liveCons = consumersByProd.get('p-live')
    const mutedCons = consumersByProd.get('p-muted')
    assert.equal(liveCons.paused, false)
    assert.equal(mutedCons.paused, true)
    assert.equal(mutedCons.pauseCalls, 1)

    const sig = testEnv.signalingInstances[0]
    const initialResumes = sig.requests.filter((r) => r.method === 'resumeConsumer').length
    assert.equal(initialResumes, 1) // только p-live

    // Вызываем resume через onOpen
    sig.opts.onOpen()
    await hook.flush()

    const allResumes = sig.requests.filter((r) => r.method === 'resumeConsumer')
    // p-live не должен запрашивать resumeConsumer повторно; p-muted должен резюмиться ровно 1 раз
    assert.deepEqual(
      allResumes.map((r) => r.data.consumerId),
      ['c-p-live', 'c-p-muted'],
    )
    assert.equal(mutedCons.paused, false)
    assert.equal(mutedCons.resumeCalls, 1)
  })

  it('recovers from StrictMode double-mount cleanup race without producing ended tracks (M5 #6)', async (t) => {
    const rawAudio = new FakeTrack('audio', 'init-mic')
    const rawVideo = new FakeTrack('video', 'init-cam')
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      stream: new FakeStream([rawAudio, rawVideo]),
    }

    // 1. Mount 1 -> завершил join, переключили микрофон (добавлен в extraLocalTracks), Unmount 1 остановил extraLocalTracks
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush(12)

    await hook.current.changeAudioDevice('mic-2')
    await hook.flush(8)

    harness.unmountEffectsOnly()
    // Смена устройства остановила старый трек, а cleanup остановил новый из extraLocalTracks
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(testEnv.pipelines[1].cleanedUp, true)

    // Mount 2 (StrictMode remount): joinAndPublish должен переоткрыть ended audio track, не передавая ended track в produce()
    harness.mountEffectOnlyKeepRefs(() => useRoom({ session }))
    await hook.flush()

    const secondSendTr = testEnv.sendTransports[1]
    const audioProd2 = secondSendTr.producers.find((p) => p.appData.source === 'webcam' && p.track.kind === 'audio')
    const videoProd2 = secondSendTr.producers.find((p) => p.appData.source === 'webcam' && p.track.kind === 'video')
    assert.ok(audioProd2)
    assert.ok(videoProd2)
    assert.equal(audioProd2.track.readyState, 'live')
    assert.equal(videoProd2.track.readyState, 'live')
  })

  it('cleans up leaked audio pipeline when unmount happens during in-flight ensureAudioPipeline (M5 #6)', async (t) => {
    let resolvePipeline
    testEnv.onCreatePipeline = (rt) => new Promise((res) => {
      resolvePipeline = () => {
        const pt = new FakeTrack('audio', 'late-proc')
        const pipe = {
          rawTrack: rt,
          track: pt,
          cleanedUp: false,
          cleanup() {
            this.cleanedUp = true
            pt.stop()
          },
        }
        testEnv.pipelines.push(pipe)
        res(pipe)
      }
    })
    const session = {
      roomId: 'r2',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      stream: new FakeStream([new FakeTrack('audio', 'm1')]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()
    hook.unmount()
    assert.equal(typeof resolvePipeline, 'function')
    resolvePipeline()
    await hook.flush()
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
  })

  it('keeps active mount2 audio pipeline on out-of-order StrictMode resolution and cleans up changeAudioDevice pipeline on unmount (BUG 1)', async (t) => {
    // 1. StrictMode double-mount: mount2 резолвится раньше mount1
    const pendingPipes = []
    testEnv.onCreatePipeline = (rt) => new Promise((res) => {
      const idx = pendingPipes.length + 1
      pendingPipes.push(() => {
        const pt = new FakeTrack('audio', `proc-${idx}`)
        const pipe = {
          id: idx,
          rawTrack: rt,
          track: pt,
          cleanedUp: false,
          setEnabledCalls: [],
          setEnabled(v) {
            this.setEnabledCalls.push(v)
          },
          async setLevel() {},
          cleanup() {
            this.cleanedUp = true
            pt.stop()
          },
        }
        testEnv.pipelines.push(pipe)
        res(pipe)
      })
    })

    const session = {
      roomId: 'r-strict-order',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      stream: new FakeStream([new FakeTrack('audio', 'mic-1')]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    await hook.flush()
    assert.equal(pendingPipes.length, 1)

    harness.unmountEffectsOnly()
    harness.mountEffectOnlyKeepRefs(() => useRoom({ session }))
    await hook.flush()
    assert.equal(pendingPipes.length, 2)

    // Сначала резолвим pipeline второго маунта, затем устаревший первый
    pendingPipes[1]()
    await hook.flush()
    pendingPipes[0]()
    await hook.flush()

    const pipe2 = testEnv.pipelines.find((p) => p.id === 2)
    const pipe1 = testEnv.pipelines.find((p) => p.id === 1)
    assert.equal(pipe1.cleanedUp, true)
    assert.equal(pipe2.cleanedUp, false)

    hook.current.toggleDeepFilter()
    assert.equal(pipe2.setEnabledCalls.length, 1)

    hook.unmount()
    assert.equal(pipe2.cleanedUp, true)

    // 2. Размонтирование во время await ensureAudioPipeline внутри changeAudioDevice
    resetEnv()
    const devicePipes = []
    testEnv.onCreatePipeline = (rt) => new Promise((res) => {
      const idx = devicePipes.length + 1
      devicePipes.push(() => {
        const pt = new FakeTrack('audio', `dev-proc-${idx}`)
        const pipe = {
          id: idx,
          rawTrack: rt,
          track: pt,
          cleanedUp: false,
          setEnabledCalls: [],
          setEnabled(v) { this.setEnabledCalls.push(v) },
          async setLevel() {},
          cleanup() {
            this.cleanedUp = true
            pt.stop()
          },
        }
        testEnv.pipelines.push(pipe)
        res(pipe)
      })
    })

    const session2 = {
      roomId: 'r-dev-unmount',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      stream: new FakeStream([new FakeTrack('audio', 'mic-init')]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush()
    devicePipes[0]()
    await hook2.flush()

    const audioProd = testEnv.sendTransports[0].producers.find((p) => p.appData.source === 'webcam')
    const changePromise = hook2.current.changeAudioDevice('mic-2')
    await hook2.flush(5)
    assert.equal(devicePipes.length, 2)

    hook2.unmount()
    devicePipes[1]()
    await changePromise
    await hook2.flush()

    const devPipe2 = testEnv.pipelines.find((p) => p.id === 2)
    assert.equal(devPipe2.cleanedUp, true)
    assert.equal(devPipe2.track.stopped, true)
    assert.equal(audioProd.replacedTracks.length, 0)
  })

  it('pauses consumer on resumeConsumer rejection and resumes without duplicate on reconnect (BUG 2)', async (t) => {
    const createdConsumers = []
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.id}`),
      })
      createdConsumers.push(c)
      return c
    }

    let joinCount = 0
    let resumeCount = 0
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        joinCount += 1
        return {
          resumed: joinCount > 1,
          transports: joinCount > 1 ? [{ id: 'tr-recv' }] : undefined,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [{
            id: 'peer-2',
            displayName: 'Bob',
            producers: [{ producerId: 'rp-1', paused: false }],
          }],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: `c-${createdConsumers.length + 1}`,
          producerId: data.producerId,
          peerId: 'peer-2',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      if (method === 'resumeConsumer') {
        resumeCount += 1
        if (resumeCount === 1) {
          throw new Error('Соединение закрыто')
        }
        return {}
      }
      return {}
    }

    const session = { roomId: 'r-resume-fail', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    // После ошибки resumeConsumer consumer остаётся один, на паузе и без трека в UI
    assert.equal(createdConsumers.length, 1)
    assert.equal(createdConsumers[0].id, 'c-1')
    assert.equal(createdConsumers[0].closed, false)
    assert.equal(createdConsumers[0].paused, true)
    assert.equal(hook.current.remotePeers[0].tracks['webcam:video'], undefined)

    // Реконнект с resumed: true должен резюмить c-1, а не создавать дубль c-2
    const sig = testEnv.signalingInstances[0]
    sig.opts.onOpen()
    await hook.flush()

    assert.equal(createdConsumers.length, 1)
    assert.equal(createdConsumers[0].paused, false)
    assert.equal(createdConsumers[0].resumeCalls, 1)
    assert.equal(hook.current.remotePeers[0].tracks['webcam:video'], createdConsumers[0].track)
    assert.equal(sig.requests.filter((r) => r.method === 'consume').length, 1)
    assert.deepEqual(
      sig.requests.filter((r) => r.method === 'resumeConsumer').map((r) => r.data.consumerId),
      ['c-1', 'c-1'],
    )
  })

  it('ignores stale screen:video producer trackended after replacement (BUG 3)', async (t) => {
    const session = {
      roomId: 'r-screen-stale',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    await hook.current.toggleScreenShare()
    await hook.flush(5)
    const scr1 = testEnv.sendTransports[0].producers.find((p) => p.appData.source === 'screen')
    assert.ok(scr1)
    assert.equal(hook.current.screenEnabled, true)

    // Полный re-join заменяет транспорт и закрывает scr1
    const sig = testEnv.signalingInstances[0]
    sig.opts.onNotification('mediaStalled', {})
    await hook.flush(15)

    // Запускаем новый показ экрана scr2
    await hook.current.toggleScreenShare()
    await hook.flush(5)
    const scr2 = testEnv.sendTransports[1].producers.find((p) => p.appData.source === 'screen')
    assert.ok(scr2)
    assert.notEqual(scr1, scr2)
    assert.equal(hook.current.screenEnabled, true)

    // Запоздавшее событие trackended от scr1 не должно закрывать активный scr2
    scr1.emit('trackended')
    await hook.flush(5)

    assert.equal(scr2.closed, false)
    assert.equal(hook.current.screenEnabled, true)
    assert.equal(hook.current.localScreenTrack, scr2.track)
    assert.ok(!sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === scr2.id))
  })

  it('completes joinAndPublish when changeAudioDevice supersedes ensureAudioPipeline mid-join (BUG1-F)', async (t) => {
    const pendingPipes = []
    testEnv.onCreatePipeline = (rt) => new Promise((res) => {
      const idx = pendingPipes.length + 1
      pendingPipes.push(() => {
        const pt = new FakeTrack('audio', `proc-${idx}-${rt.id}`)
        const pipe = {
          id: idx,
          rawTrack: rt,
          track: pt,
          cleanedUp: false,
          setEnabledCalls: [],
          setEnabled(v) { this.setEnabledCalls.push(v) },
          async setLevel() {},
          cleanup() {
            this.cleanedUp = true
            pt.stop()
          },
        }
        testEnv.pipelines.push(pipe)
        res(pipe)
      })
    })
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [{
            id: 'peer-2',
            displayName: 'Bob',
            producers: [{ producerId: 'rem-vid-1', paused: false }],
          }],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: 'cons-1',
          producerId: data.producerId,
          peerId: 'peer-2',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const rawAudio = new FakeTrack('audio', 'mic-1')
    const rawVideo = new FakeTrack('video', 'cam-1')
    const session = {
      roomId: 'r-bug1f',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      stream: new FakeStream([rawAudio, rawVideo]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush(10)
    assert.equal(pendingPipes.length, 1)

    // Меняем микрофон пока joinAndPublish ждёт ensureAudioPipeline
    const changePromise = hook.current.changeAudioDevice('mic-2')
    await hook.flush(5)
    assert.equal(pendingPipes.length, 2)

    // Новый пайплайн от changeAudioDevice завершается первым, старый join-вызов возвращает null
    pendingPipes[1]()
    await changePromise
    pendingPipes[0]()
    await hook.flush()

    assert.equal(hook.current.phase, 'joined')
    const sendProds = testEnv.sendTransports[0].producers
    const audioProd = sendProds.find((p) => p.track.kind === 'audio')
    const videoProd = sendProds.find((p) => p.track.kind === 'video')
    const pipe1 = testEnv.pipelines.find((p) => p.id === 1)
    const pipe2 = testEnv.pipelines.find((p) => p.id === 2)
    assert.ok(audioProd)
    assert.ok(videoProd)
    assert.equal(audioProd.track, pipe2.track)
    assert.equal(pipe1.cleanedUp, true)
    assert.equal(pipe2.cleanedUp, false)
    assert.equal(hook.current.remotePeers.length, 1)
    assert.ok(hook.current.remotePeers[0].tracks['webcam:video'])
  })

  it('stops tracks and skips pipeline/publish on unmount or StrictMode remount during getUserMedia in toggleAudio/toggleVideo (BUG1-C/C2)', async (t) => {
    // 1. Размонтирование во время getUserMedia в toggleAudio и toggleVideo
    const gumTracks = []
    const resolvers = []
    testEnv.onGetUserMedia = (constraints) => new Promise((res) => {
      const track = new FakeTrack(constraints.audio ? 'audio' : 'video')
      gumTracks.push(track)
      resolvers.push(() => res(new FakeStream([track])))
    })

    const session = {
      roomId: 'r-bug1c',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }
    const hook = harness.mount(() => useRoom({ session }))
    await hook.flush()

    const audioP = hook.current.toggleAudio()
    const videoP = hook.current.toggleVideo()
    await Promise.resolve()
    assert.equal(resolvers.length, 2)

    hook.unmount()
    resolvers[0]()
    resolvers[1]()
    await Promise.all([audioP, videoP])
    await hook.flush()

    assert.equal(gumTracks[0].stopped, true)
    assert.equal(gumTracks[1].stopped, true)
    assert.equal(testEnv.pipelines.length, 0)
    assert.equal(testEnv.sendTransports[0].producers.length, 0)

    // 2. StrictMode remount во время getUserMedia: старые вызовы не должны публиковать на mount2
    resetEnv()
    const strictTracks = []
    const strictResolvers = []
    testEnv.onGetUserMedia = (constraints) => new Promise((res) => {
      const track = new FakeTrack(constraints.audio ? 'audio' : 'video')
      strictTracks.push(track)
      strictResolvers.push(() => res(new FakeStream([track])))
    })

    const hook2 = harness.mount(() => useRoom({ session }))
    t.after(() => hook2.unmount())
    await hook2.flush()

    const staleAudioP = hook2.current.toggleAudio()
    const staleVideoP = hook2.current.toggleVideo()
    await Promise.resolve()

    harness.unmountEffectsOnly()
    harness.mountEffectOnlyKeepRefs(() => useRoom({ session }))
    await hook2.flush()

    strictResolvers[0]()
    strictResolvers[1]()
    await Promise.all([staleAudioP, staleVideoP])
    await hook2.flush()

    assert.equal(strictTracks[0].stopped, true)
    assert.equal(strictTracks[1].stopped, true)
    assert.equal(testEnv.pipelines.length, 0)
    assert.equal(testEnv.sendTransports[1].producers.length, 0)

    // 3. Недоступный sendTransport в toggleAudio чистит и rawTrack, и созданный пайплайн
    resetEnv()
    let resolveSendTr
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return { resumed: false, iceServers: [], rtpCapabilities: { codecs: [] }, peers: [] }
      }
      if (method === 'createWebRtcTransport' && data.direction === 'send') {
        return new Promise((res) => { resolveSendTr = res })
      }
      return {}
    }
    const noTrTracks = []
    testEnv.onGetUserMedia = async (constraints) => {
      const track = new FakeTrack(constraints.audio ? 'audio' : 'video')
      noTrTracks.push(track)
      return new FakeStream([track])
    }

    const hook3 = harness.mount(() => useRoom({ session }))
    t.after(() => {
      resolveSendTr?.({ id: 'tr-send', iceParameters: {}, iceCandidates: [], dtlsParameters: {} })
      hook3.unmount()
    })
    await hook3.flush()

    await hook3.current.toggleAudio()
    assert.equal(noTrTracks.length, 1)
    assert.equal(noTrTracks[0].stopped, true)
    assert.equal(testEnv.pipelines.length, 1)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(hook3.current.audioEnabled, false)
  })

  it('reverts paused state and retries resumeConsumer on 3rd reconnect when reconcilePeers resumeConsumer rejects (BUG2-C)', async (t) => {
    const createdConsumers = []
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.id}`),
      })
      createdConsumers.push(c)
      return c
    }

    let joinCount = 0
    let resumeCount = 0
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        joinCount += 1
        return {
          resumed: joinCount > 1,
          transports: joinCount > 1 ? [{ id: 'tr-recv' }] : undefined,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [{
            id: 'peer-2',
            displayName: 'Bob',
            producers: [{ producerId: 'rp-1', paused: false }],
          }],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: 'c-1',
          producerId: data.producerId,
          peerId: 'peer-2',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      if (method === 'resumeConsumer') {
        resumeCount += 1
        if (resumeCount <= 2) {
          throw new Error(`Транзиентный обрыв #${resumeCount}`)
        }
        return {}
      }
      return {}
    }

    const session = { roomId: 'r-bug2c', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    assert.equal(createdConsumers[0].paused, true)

    // 2-е подключение: reconcilePeers пытается резюмить, но resumeConsumer падает
    const sig = testEnv.signalingInstances[0]
    sig.opts.onOpen()
    await hook.flush()

    assert.equal(resumeCount, 2)
    assert.equal(createdConsumers[0].paused, true)
    assert.equal(hook.current.remotePeers[0].tracks['webcam:video'], null)

    // 3-е подключение: reconcilePeers видит entry.paused === true и повторяет resumeConsumer успешно
    sig.opts.onOpen()
    await hook.flush()

    assert.equal(resumeCount, 3)
    assert.equal(createdConsumers[0].paused, false)
    assert.equal(hook.current.remotePeers[0].tracks['webcam:video'], createdConsumers[0].track)
  })

  it('stops newRawTrack and clears rawAudioTrack if ensureAudioPipeline rejects in changeAudioDevice (BUG1-G)', async (t) => {
    const session = {
      roomId: 'r-bug1g',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      stream: new FakeStream([new FakeTrack('audio', 'mic-init')]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const failedTracks = []
    testEnv.onGetUserMedia = async () => {
      const track = new FakeTrack('audio', `mic-fail-${failedTracks.length + 1}`)
      failedTracks.push(track)
      return new FakeStream([track])
    }
    testEnv.onCreatePipeline = async () => {
      throw new Error('WASM load failed')
    }

    await assert.rejects(
      () => hook.current.changeAudioDevice('mic-2'),
      /WASM load failed/,
    )

    assert.equal(failedTracks.length, 1)
    assert.equal(failedTracks[0].stopped, true)
    // Поскольку rawAudioTrack очищен, повторный changeAudioDevice не вызывает getUserMedia
    await hook.current.changeAudioDevice('mic-3')
    assert.equal(failedTracks.length, 1)
  })

  it('stops rawTrack and skips publish on StrictMode remount when ensureAudioPipeline rejects in toggleAudio (BUG1-C3)', async (t) => {
    const gumTracks = []
    testEnv.onGetUserMedia = async () => {
      const track = new FakeTrack('audio', `mic-remount-${gumTracks.length + 1}`)
      gumTracks.push(track)
      return new FakeStream([track])
    }
    let rejectRaw1
    testEnv.onCreatePipeline = (rawTrack) => {
      if (rawTrack === gumTracks[0]) {
        return new Promise((_, rej) => {
          rejectRaw1 = rej
        })
      }
      const processedTrack = new FakeTrack('audio', `proc-${rawTrack.id}`)
      const pipe = {
        rawTrack,
        track: processedTrack,
        cleanedUp: false,
        setEnabled() {},
        async setLevel() {},
        cleanup() {
          this.cleanedUp = true
          processedTrack.stop()
        },
      }
      testEnv.pipelines.push(pipe)
      return Promise.resolve(pipe)
    }

    const session = {
      roomId: 'r-bug1c3',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const toggleP = hook.current.toggleAudio()
    await hook.flush(5)
    assert.equal(gumTracks.length, 1)
    assert.ok(rejectRaw1)

    // StrictMode remount пока createDeepFilterPipeline(raw1) ещё не завершился
    harness.unmountEffectsOnly()
    harness.mountEffectOnlyKeepRefs(() => useRoom({ session }))
    await hook.flush()
    assert.equal(testEnv.sendTransports.length, 2)
    assert.equal(testEnv.sendTransports[1].closed, false)

    rejectRaw1(new Error('WASM load failed'))
    await toggleP
    await hook.flush()

    const raw1 = gumTracks[0]
    assert.equal(raw1.stopped, true)
    assert.ok(testEnv.sendTransports[1].producers.every((p) => p.track !== raw1 && p.track.readyState === 'live'))
    assert.equal(testEnv.sendTransports[1].producers.length, 1)

    // Unmount во время отклонённого ensureAudioPipeline также очищает rawAudioTrack
    resetEnv()
    const unmountRaw = new FakeTrack('audio', 'mic-unmount-1')
    testEnv.onGetUserMedia = async () => new FakeStream([unmountRaw])
    let rejectUnmount
    testEnv.onCreatePipeline = () => new Promise((_, rej) => { rejectUnmount = rej })

    const hook2 = harness.mount(() => useRoom({ session }))
    await hook2.flush()
    const toggleP2 = hook2.current.toggleAudio()
    await hook2.flush(5)
    assert.ok(rejectUnmount)

    hook2.unmount()
    rejectUnmount(new Error('WASM load failed'))
    await toggleP2
    await hook2.flush()

    assert.equal(unmountRaw.stopped, true)
    assert.equal(testEnv.sendTransports[0].producers.length, 0)
  })

  it('stops acquired tracks on unmount/remount during getUserMedia/getDisplayMedia in changeVideoDevice and toggleScreenShare (BUG1-H)', async (t) => {
    const initVideo = new FakeTrack('video', 'cam-init')
    const session = {
      roomId: 'r-bug1h',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      stream: new FakeStream([initVideo]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    await hook.flush()

    const pendingVideo = new FakeTrack('video', 'cam-next')
    let resolveGum
    testEnv.onGetUserMedia = () => new Promise((res) => {
      resolveGum = () => res(new FakeStream([pendingVideo]))
    })

    const changeP = hook.current.changeVideoDevice('cam-next')
    await Promise.resolve()
    assert.ok(resolveGum)

    hook.unmount()
    resolveGum()
    await changeP
    await hook.flush()
    assert.equal(pendingVideo.stopped, true)

    // StrictMode remount во время getDisplayMedia в toggleScreenShare
    resetEnv()
    const screenSession = {
      roomId: 'r-screen-remount',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }
    const hook2 = harness.mount(() => useRoom({ session: screenSession }))
    t.after(() => hook2.unmount())
    await hook2.flush()

    const pendingScreen = new FakeTrack('video', 'screen-remount')
    let resolveDisplay
    testEnv.onGetDisplayMedia = () => new Promise((res) => {
      resolveDisplay = () => res(new FakeStream([pendingScreen]))
    })

    const shareP = hook2.current.toggleScreenShare()
    await Promise.resolve()
    assert.ok(resolveDisplay)

    harness.unmountEffectsOnly()
    harness.mountEffectOnlyKeepRefs(() => useRoom({ session: screenSession }))
    await hook2.flush()

    resolveDisplay()
    await shareP
    await hook2.flush()

    assert.equal(pendingScreen.stopped, true)
    assert.equal(testEnv.sendTransports[1].producers.length, 0)
    assert.equal(hook2.current.screenEnabled, false)
  })
})
