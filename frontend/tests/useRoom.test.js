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

class FakeTrack extends EventTarget {
  constructor(kind, id = `${kind}-${++FakeTrack.seq}`) {
    super()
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
      async load(opts) {
        return testEnv.onDeviceLoad?.(opts)
      }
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
        this.closedByUs = false
        this.status = 'connecting'
        this.requests = []
        testEnv.signalingInstances.push(this)
        queueMicrotask(() => {
          if (!this.closed) {
            this.status = 'open'
            opts.onOpen?.()
          }
        })
      }
      async request(method, data) {
        this.requests.push({ method, data })
        return testEnv.onSignalingRequest(method, data, this)
      }
      close() {
        this.closed = true
        this.closedByUs = true
        this.terminal = true
        this.status = 'closed'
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
    onDeviceLoad: null,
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

  it('stops unused initial tracks when joining muted/cam-off and toggleDeepFilter applies noiseSuppression constraint (M5 #6)', async (t) => {
    const unusedAudio = new FakeTrack('audio', 'mic-unused')
    const unusedVideo = new FakeTrack('video', 'cam-unused')
    const mutedSession = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      deepFilterEnabled: false,
      stream: new FakeStream([unusedAudio, unusedVideo]),
    }

    const mutedHook = harness.mount(() => useRoom({ session: mutedSession }))
    t.after(() => mutedHook.unmount())
    await mutedHook.flush()

    assert.equal(testEnv.sendTransports[0].producers.length, 0)
    assert.equal(unusedAudio.stopped, true)
    assert.equal(unusedVideo.stopped, true)
    assert.equal(mutedHook.current.audioEnabled, false)
    assert.equal(mutedHook.current.videoEnabled, false)

    mutedHook.unmount()
    resetEnv()

    const audioTrack = new FakeTrack('audio', 'mic-1')
    const session = {
      roomId: 'r1',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      deepFilterEnabled: false,
      stream: new FakeStream([audioTrack]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    assert.equal(testEnv.sendTransports[0].producers.length, 1)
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

  it('lazily consumes screen:video only on watchScreen and reuses paused consumer across unwatch/watch (M7 #1)', async (t) => {
    const consumeCalls = []
    const createdConsumers = []
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
      })
      createdConsumers.push(c)
      return c
    }
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [
            {
              id: 'p2',
              displayName: 'Bob',
              producers: [
                { producerId: 'cam-2', kind: 'video', source: 'webcam', paused: false },
                { producerId: 'scr-2', kind: 'video', source: 'screen', paused: false },
              ],
            },
          ],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        consumeCalls.push(data.producerId)
        const isScr = data.producerId.startsWith('scr-')
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: isScr ? (data.producerId === 'scr-2' ? 'p2' : 'p3') : 'p2',
          kind: 'video',
          source: isScr ? 'screen' : 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = { roomId: 'r-lazy', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const sig = testEnv.signalingInstances[0]
    // При входе первый чужой screen:video (p2) автопотребляется вместе с webcam:video
    assert.deepEqual(consumeCalls, ['cam-2', 'scr-2'])
    assert.equal(hook.current.remotePeers[0].screenProducerId, 'scr-2')
    assert.ok(hook.current.remotePeers[0].tracks['screen:video'])
    assert.equal(hook.current.watchedScreens.has('p2'), true)

    // Живое уведомление newProducer для второго чужого экрана (p3) остаётся ленивым
    sig.opts.onNotification('newPeer', { peerId: 'p3', displayName: 'Carol' })
    sig.opts.onNotification('newProducer', { peerId: 'p3', producerId: 'scr-3', kind: 'video', source: 'screen' })
    await hook.flush()
    assert.deepEqual(consumeCalls, ['cam-2', 'scr-2'])
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-3')
    assert.equal(hook.current.watchedScreens.has('p3'), false)

    // Клик «Смотреть стрим» запускает consume + resumeConsumer для p3
    await hook.current.watchScreen('p3')
    await hook.flush()
    assert.deepEqual(consumeCalls, ['cam-2', 'scr-2', 'scr-3'])
    assert.equal(hook.current.watchedScreens.has('p3'), true)
    assert.ok(hook.current.remotePeers[1].tracks['screen:video'])

    // «Прекратить просмотр» ставит consumer на паузу и шлёт pauseConsumer, сохраняя screenProducerId
    await hook.current.unwatchScreen('p3')
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p3'), false)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-3')
    assert.equal(createdConsumers[2].paused, true)
    assert.ok(sig.requests.some((r) => r.method === 'pauseConsumer' && r.data.consumerId === 'c-scr-3'))

    // Повторный «Смотреть стрим» переиспользует существующий consumer без нового consume
    await hook.current.watchScreen('p3')
    await hook.flush()
    assert.deepEqual(consumeCalls, ['cam-2', 'scr-2', 'scr-3'])
    assert.equal(createdConsumers[2].paused, false)
    assert.ok(hook.current.remotePeers[1].tracks['screen:video'])
  })

  it('handles unwatchScreen races, reconnect userPaused isolation, producerClosed, and peerClosed (M7 #1)', async (t) => {
    const createdConsumers = []
    let resolveResumeScreen
    let failPauseOnce = false
    let joinCount = 0

    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
      })
      createdConsumers.push(c)
      return c
    }
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        joinCount += 1
        return {
          resumed: joinCount > 1,
          transports: joinCount > 1 ? [{ id: 'tr-recv' }] : undefined,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [
            {
              id: 'p2',
              displayName: 'Bob',
              producers: [{ producerId: 'scr-2', kind: 'video', source: 'screen', paused: false }],
            },
            {
              id: 'p3',
              displayName: 'Carol',
              producers: [{ producerId: 'scr-3', kind: 'video', source: 'screen', paused: false }],
            },
          ],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: data.producerId === 'scr-2' ? 'p2' : 'p3',
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      if (method === 'resumeConsumer' && data.consumerId === 'c-scr-3') {
        return new Promise((res) => { resolveResumeScreen = res })
      }
      if (method === 'pauseConsumer' && failPauseOnce) {
        failPauseOnce = false
        throw new Error('offline')
      }
      return {}
    }

    const session = { roomId: 'r-lazy-race', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const sig = testEnv.signalingInstances[0]
    // При входе в комнату с 2 чужими экранами (p2 и p3) оба остаются ленивыми
    assert.equal(hook.current.watchedScreens.size, 0)
    assert.equal(createdConsumers.length, 0)
    assert.equal(hook.current.remotePeers[0].tracks['screen:video'], undefined)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], undefined)

    // Подключаем p2 и ставим на паузу, чтобы проверить, что reconcilePeers не снимает паузу
    await hook.current.watchScreen('p2')
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    await hook.current.unwatchScreen('p2')
    await hook.flush()

    // 1. unwatchScreen пока resumeConsumer ещё в пути для p3 (второго экрана) -> после ответа consumer остаётся на паузе
    const watchP = hook.current.watchScreen('p3')
    await hook.flush()
    assert.ok(resolveResumeScreen)

    failPauseOnce = true
    await hook.current.unwatchScreen('p3')
    resolveResumeScreen({})
    await watchP
    await hook.flush()

    assert.equal(createdConsumers[1].paused, true)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)

    // 2. producerResumed не снимает пользовательскую паузу
    sig.opts.onNotification('producerPaused', { producerId: 'scr-3' })
    sig.opts.onNotification('producerResumed', { producerId: 'scr-3' })
    await hook.flush()
    assert.equal(createdConsumers[1].paused, true)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)

    // 3. reconcilePeers (resumed=true) не снимает userPaused даже при prod.paused=false на сервере
    sig.opts.onOpen()
    await hook.flush()
    assert.equal(createdConsumers[0].paused, true)
    assert.equal(hook.current.remotePeers[0].tracks['screen:video'], null)
    assert.equal(createdConsumers[1].paused, true)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)

    // 4. producerClosed очищает screenProducerId у p3
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-3')
    sig.opts.onNotification('producerClosed', { producerId: 'scr-3' })
    await hook.flush()
    assert.equal(hook.current.remotePeers[1].screenProducerId, null)

    // 5. peerClosed очищает watchedScreens и удаляет участника
    sig.opts.onNotification('peerClosed', { peerId: 'p2' })
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), false)
    assert.equal(hook.current.remotePeers.length, 1)
  })

  it('keeps local mic/cam/stop-screen responsive during reconnecting and flushes on resumed (M7 #3)', async (t) => {
    let joinCount = 0
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        joinCount += 1
        return {
          resumed: joinCount > 1,
          transports: joinCount > 1 ? [{ id: 'tr-send' }] : undefined,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      return {}
    }

    const rawAudio = new FakeTrack('audio', 'mic-reconn')
    const rawVideo = new FakeTrack('video', 'cam-reconn')
    const session = {
      roomId: 'r-reconn-ctl',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      stream: new FakeStream([rawAudio, rawVideo]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    await hook.current.toggleScreenShare()
    await hook.flush()
    assert.equal(hook.current.screenEnabled, true)

    const sig = testEnv.signalingInstances[0]
    const sendTr = testEnv.sendTransports[0]
    const audioProd = sendTr.producers[0]
    const videoProd = sendTr.producers[1]
    const screenProd = sendTr.producers[2]

    // Переходим в reconnecting с оборванным сигналингом
    sig.status = 'reconnecting'
    sig.opts.onStatusChange('reconnecting')
    await hook.flush()
    assert.equal(hook.current.phase, 'reconnecting')

    const reqBefore = sig.requests.length
    // Локальное выключение в reconnecting сразу освобождает железо и ставит closeProducer в очередь
    await hook.current.toggleAudio()
    await hook.current.toggleVideo()
    await hook.current.toggleScreenShare()
    await hook.flush()

    assert.equal(hook.current.audioEnabled, false)
    assert.equal(hook.current.videoEnabled, false)
    assert.equal(hook.current.screenEnabled, false)
    assert.equal(audioProd.closed, true)
    assert.equal(videoProd.closed, true)
    assert.equal(screenProd.closed, true)
    assert.equal(rawAudio.stopped, true)
    assert.equal(rawVideo.stopped, true)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(sig.requests.length, reqBefore)

    // После resumed=true отложенные closeProducer отправляются для всех трёх продюсеров
    sig.status = 'open'
    sig.opts.onOpen()
    await hook.flush()
    assert.equal(hook.current.phase, 'joined')
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === audioProd.id))
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === videoProd.id))
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === screenProd.id))

    // toggleAudio/toggleVideo без продюсера в reconnecting не вызывают getUserMedia
    hook.unmount()
    resetEnv()
    const sessionNoProd = { roomId: 'r-no-prod', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hookNoProd = harness.mount(() => useRoom({ session: sessionNoProd }))
    t.after(() => hookNoProd.unmount())
    await hookNoProd.flush()
    const sig2 = testEnv.signalingInstances[0]
    sig2.status = 'reconnecting'
    sig2.opts.onStatusChange('reconnecting')
    await hookNoProd.flush()
    await hookNoProd.current.toggleAudio()
    await hookNoProd.current.toggleVideo()
    assert.equal(testEnv.getUserMediaCalls.length, 0)
  })

  it('transitions from connecting to error on terminal 4002 close, ignoring closedByUs (M7 #3 / 4002)', async (t) => {
    let customSig
    const session = { roomId: 'r-4002', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }

    // Не открываем сокет автоматически — имитируем отказ рукопожатия 4002 до join
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    customSig = testEnv.signalingInstances[0]
    customSig.closed = true // отменяем запланированный onOpen из конструктора мока
    customSig.closedByUs = false
    customSig.opts.onNotification('error', { message: 'Некорректный идентификатор участника' })
    customSig.opts.onStatusChange('closed')
    await hook.flush()

    assert.equal(hook.current.phase, 'error')
    assert.equal(hook.current.error, 'Некорректный идентификатор участника')

    // Закрытие по нашей инициативе (closedByUs=true) не должно переводить в error
    resetEnv()
    const hook2 = harness.mount(() => useRoom({ session }))
    t.after(() => hook2.unmount())
    const sig2 = testEnv.signalingInstances[0]
    sig2.closed = true
    sig2.closedByUs = true
    sig2.opts.onStatusChange('closed')
    await hook2.flush()
    assert.equal(hook2.current.phase, 'connecting')
  })

  it('defers newProducer and watchScreen during device.load() and drains only active watched screens after ready (M7 #1 / Probe 1.6)', async (t) => {
    const consumeCalls = []
    let resolveLoad
    testEnv.onDeviceLoad = () => new Promise((res) => { resolveLoad = res })
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return { resumed: false, iceServers: [], rtpCapabilities: { codecs: [] }, peers: [] }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        consumeCalls.push(data.producerId)
        const isScr = data.producerId.startsWith('scr-')
        const peerId = data.producerId.endsWith('-3') ? 'p3' : 'p2'
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId,
          kind: 'video',
          source: isScr ? 'screen' : 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = { roomId: 'r-probe-16', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush(10)
    assert.equal(typeof resolveLoad, 'function')

    const sig = testEnv.signalingInstances[0]
    // Пока Device ещё грузится, приходят newProducer и клик «Смотреть стрим»
    sig.opts.onNotification('newPeer', { peerId: 'p2', displayName: 'Bob' })
    sig.opts.onNotification('newProducer', { peerId: 'p2', producerId: 'cam-2', kind: 'video', source: 'webcam' })
    sig.opts.onNotification('newProducer', { peerId: 'p2', producerId: 'scr-2', kind: 'video', source: 'screen' })
    sig.opts.onNotification('newPeer', { peerId: 'p3', displayName: 'Carol' })
    sig.opts.onNotification('newProducer', { peerId: 'p3', producerId: 'scr-3', kind: 'video', source: 'screen' })
    await hook.flush(5)

    await hook.current.watchScreen('p2')
    await hook.current.watchScreen('p3')
    await hook.current.unwatchScreen('p3')
    assert.deepEqual(consumeCalls, [])

    resolveLoad()
    await hook.flush()

    assert.deepEqual(consumeCalls, ['cam-2', 'scr-2'])
    assert.ok(hook.current.remotePeers[0].tracks['webcam:video'])
    assert.ok(hook.current.remotePeers[0].tracks['screen:video'])
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-3')
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)
  })

  it('drops stale in-flight screen:video consume after producerClosed without resurrecting screenProducerId (M7 #1 / Probe 1.7)', async (t) => {
    const createdConsumers = []
    let resolveConsume
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
      })
      createdConsumers.push(c)
      return c
    }
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [
            {
              id: 'p1',
              displayName: 'Eve',
              producers: [{ producerId: 'scr-1', kind: 'video', source: 'screen', paused: false }],
            },
            {
              id: 'p2',
              displayName: 'Bob',
              producers: [{ producerId: 'scr-2', kind: 'video', source: 'screen', paused: false }],
            },
          ],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        if (data.producerId === 'scr-2') {
          return new Promise((res) => {
            resolveConsume = () => res({
              id: 'c-scr-2',
              producerId: data.producerId,
              peerId: 'p2',
              kind: 'video',
              source: 'screen',
              rtpParameters: {},
              producerPaused: false,
            })
          })
        }
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: 'p1',
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = { roomId: 'r-probe-17', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const watchP = hook.current.watchScreen('p2')
    await hook.flush(5)
    assert.equal(typeof resolveConsume, 'function')

    const sig = testEnv.signalingInstances[0]
    sig.opts.onNotification('producerClosed', { producerId: 'scr-2' })
    await hook.flush(5)
    assert.equal(hook.current.remotePeers[1].screenProducerId, null)

    resolveConsume()
    await watchP
    await hook.flush()

    assert.equal(createdConsumers.length, 1)
    assert.equal(createdConsumers[0].closed, true)
    assert.equal(hook.current.remotePeers[1].screenProducerId, null)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)
    assert.equal(hook.current.watchedScreens.has('p2'), false)
    assert.equal(sig.requests.filter((r) => r.method === 'resumeConsumer' && r.data.consumerId === 'c-scr-2').length, 0)
  })

  it('drops stale in-flight screen:video consume after replacement newProducer without overwriting newer screenProducerId (M7 #1 / Probe 1.8)', async (t) => {
    const createdConsumers = []
    let resolveStaleConsume
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
      })
      createdConsumers.push(c)
      return c
    }
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [
            {
              id: 'p1',
              displayName: 'Eve',
              producers: [{ producerId: 'scr-1', kind: 'video', source: 'screen', paused: false }],
            },
            {
              id: 'p2',
              displayName: 'Bob',
              producers: [{ producerId: 'scr-2', kind: 'video', source: 'screen', paused: false }],
            },
          ],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        if (data.producerId === 'scr-2') {
          return new Promise((res) => {
            resolveStaleConsume = () => res({
              id: 'c-scr-2',
              producerId: 'scr-2',
              peerId: 'p2',
              kind: 'video',
              source: 'screen',
              rtpParameters: {},
              producerPaused: false,
            })
          })
        }
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: data.producerId === 'scr-1' ? 'p1' : 'p2',
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = { roomId: 'r-probe-18', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const watchP = hook.current.watchScreen('p2')
    await hook.flush(5)
    assert.equal(typeof resolveStaleConsume, 'function')

    const sig = testEnv.signalingInstances[0]
    sig.opts.onNotification('producerClosed', { producerId: 'scr-2' })
    sig.opts.onNotification('newProducer', { peerId: 'p2', producerId: 'scr-2b', kind: 'video', source: 'screen' })
    await hook.flush(5)
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-2b')

    resolveStaleConsume()
    await watchP
    await hook.flush()

    assert.equal(createdConsumers[0].closed, true)
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-2b')
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], null)
    assert.equal(hook.current.watchedScreens.has('p2'), false)

    await hook.current.watchScreen('p2')
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], createdConsumers[1].track)
  })

  it('ignores toggleScreenShare during reconnecting when screenEnabled is false (M7 #3)', async (t) => {
    const session = { roomId: 'r-reconn-scr', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const sig = testEnv.signalingInstances[0]
    sig.status = 'reconnecting'
    sig.opts.onStatusChange('reconnecting')
    await hook.flush()
    assert.equal(hook.current.phase, 'reconnecting')
    assert.equal(hook.current.screenEnabled, false)

    await hook.current.toggleScreenShare()
    await hook.flush()
    assert.equal(testEnv.getDisplayMediaCalls.length, 0)
    assert.equal(hook.current.screenEnabled, false)
  })

  it('does not clear watchedScreens on stale consumeScreen rejection after replacement (Probe 1.8b)', async (t) => {
    const createdConsumers = []
    let rejectStaleConsume
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
      })
      createdConsumers.push(c)
      return c
    }
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return {
          resumed: false,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [
            {
              id: 'p1',
              displayName: 'Eve',
              producers: [{ producerId: 'scr-1', kind: 'video', source: 'screen', paused: false }],
            },
            {
              id: 'p2',
              displayName: 'Bob',
              producers: [{ producerId: 'scr-2', kind: 'video', source: 'screen', paused: false }],
            },
          ],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        if (data.producerId === 'scr-2') {
          return new Promise((_res, rej) => {
            rejectStaleConsume = rej
          })
        }
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: data.producerId === 'scr-1' ? 'p1' : 'p2',
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = { roomId: 'r-probe-18b', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const watch1P = hook.current.watchScreen('p2')
    await hook.flush(5)
    assert.equal(typeof rejectStaleConsume, 'function')

    const sig = testEnv.signalingInstances[0]
    sig.opts.onNotification('producerClosed', { producerId: 'scr-2' })
    sig.opts.onNotification('newProducer', { peerId: 'p2', producerId: 'scr-2b', kind: 'video', source: 'screen' })
    await hook.flush(5)

    // Смотрим новый scr-2b до того, как устаревший consume('scr-2') отклонится
    await hook.current.watchScreen('p2')
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(createdConsumers.length, 1)
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], createdConsumers[0].track)

    rejectStaleConsume(new Error('Producer not found'))
    await watch1P
    await hook.flush()

    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(hook.current.remotePeers[1].screenProducerId, 'scr-2b')
    assert.equal(hook.current.remotePeers[1].tracks['screen:video'], createdConsumers[0].track)
  })

  it('purges departed peer non-screen producers from pendingProducerIds before device.load() resolves (Probe 1.6-peerClosed)', async (t) => {
    const consumeCalls = []
    let resolveLoad
    testEnv.onDeviceLoad = () => new Promise((res) => { resolveLoad = res })
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        return { resumed: false, iceServers: [], rtpCapabilities: { codecs: [] }, peers: [] }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        consumeCalls.push(data.producerId)
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: 'p2',
          kind: 'video',
          source: 'webcam',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      return {}
    }

    const session = { roomId: 'r-probe-16-peer', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush(10)
    assert.equal(typeof resolveLoad, 'function')

    const sig = testEnv.signalingInstances[0]
    sig.opts.onNotification('newPeer', { peerId: 'p2', displayName: 'Bob' })
    sig.opts.onNotification('newProducer', { peerId: 'p2', producerId: 'cam-2', kind: 'video', source: 'webcam' })
    sig.opts.onNotification('newPeer', { peerId: 'p4', displayName: 'Dan' })
    sig.opts.onNotification('newProducer', { peerId: 'p4', producerId: 'cam-4', kind: 'video', source: 'webcam' })
    sig.opts.onNotification('peerClosed', { peerId: 'p4' })
    await hook.flush(5)
    assert.deepEqual(consumeCalls, [])

    resolveLoad()
    await hook.flush()

    assert.deepEqual(consumeCalls, ['cam-2'])
  })

  it('cleans up audio producer and recovers via toggleAudio when rawAudioTrack fires ended under DeepFilterNet', async (t) => {
    testEnv.onCreatePipeline = async (rawTrack) => {
      const processedTrack = new FakeTrack('audio', `proc-${rawTrack.id}`)
      let cleanedUp = false
      let onRawEnded
      const pipe = {
        rawTrack,
        track: processedTrack,
        get cleanedUp() { return cleanedUp },
        setEnabled() {},
        async setLevel() {},
        cleanup() {
          if (cleanedUp) return
          cleanedUp = true
          rawTrack.removeEventListener('ended', onRawEnded)
          // Имитируем реальный MediaStreamTrack.stop() без события ended на processedTrack
          processedTrack.stop()
        },
      }
      onRawEnded = () => pipe.cleanup()
      rawTrack.addEventListener('ended', onRawEnded)
      testEnv.pipelines.push(pipe)
      return pipe
    }

    const raw1 = new FakeTrack('audio', 'mic-df-1')
    const session = {
      roomId: 'r-raw-ended',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      deepFilterEnabled: true,
      stream: new FakeStream([raw1]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const sig = testEnv.signalingInstances[0]
    const audioProd1 = testEnv.sendTransports[0].producers.find((p) => p.appData.source === 'webcam')
    assert.ok(audioProd1)
    assert.notEqual(audioProd1.track, raw1)
    assert.equal(hook.current.audioEnabled, true)

    // Отключение физического микрофона шлёт ended на raw1, но не на processedTrack
    raw1.readyState = 'ended'
    raw1.dispatchEvent(new Event('ended'))
    await hook.flush()

    assert.equal(audioProd1.closed, true)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(hook.current.audioEnabled, false)
    assert.equal(hook.current.localAudioTrack, null)
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === audioProd1.id))

    // Повторное включение должно заново запросить микрофон и создать новый продюсер
    await hook.current.toggleAudio()
    await hook.flush()
    assert.equal(testEnv.getUserMediaCalls.length, 1)
    assert.equal(hook.current.audioEnabled, true)
    assert.ok(hook.current.localAudioTrack)
    assert.equal(hook.current.localAudioTrack.readyState, 'live')

    // Смена микрофона должна снимать обработчик со старого rawTrack
    await hook.current.changeAudioDevice('mic-df-3')
    await hook.flush()
    const audioProd2 = testEnv.sendTransports[0].producers[1]
    assert.equal(audioProd2.closed, false)
    const oldRaw2 = testEnv.pipelines[1].rawTrack
    oldRaw2.readyState = 'ended'
    oldRaw2.dispatchEvent(new Event('ended'))
    await hook.flush()
    assert.equal(audioProd2.closed, false)
    assert.equal(hook.current.audioEnabled, true)
  })

  it('aborts toggleAudio and changeAudioDevice without producing or replacing with an ended track', async (t) => {
    // 1. toggleAudio: rawTrack заканчивается во время ensureAudioPipeline
    const session1 = { roomId: 'r-ended-toggle', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook1 = harness.mount(() => useRoom({ session: session1 }))
    t.after(() => hook1.unmount())
    await hook1.flush()

    const toggleRaw = new FakeTrack('audio', 'mic-die-toggle')
    testEnv.onGetUserMedia = async () => new FakeStream([toggleRaw])
    testEnv.onCreatePipeline = async (rt) => {
      rt.readyState = 'ended'
      return { track: rt, rawTrack: rt, cleanup: () => {}, isFiltered: false }
    }

    await hook1.current.toggleAudio()
    await hook1.flush()
    assert.equal(testEnv.sendTransports[0].producers.length, 0)
    assert.equal(hook1.current.audioEnabled, false)
    assert.equal(toggleRaw.stopped, true)

    // 2. changeAudioDevice: newRawTrack заканчивается во время ensureAudioPipeline
    resetEnv()
    const rawInit = new FakeTrack('audio', 'mic-init-live')
    const session2 = {
      roomId: 'r-ended-change',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      stream: new FakeStream([rawInit]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush()

    const sig2 = testEnv.signalingInstances[0]
    const audioProd = testEnv.sendTransports[0].producers.find((p) => p.appData.source === 'webcam')
    const deadSwapTrack = new FakeTrack('audio', 'mic-die-swap')
    const recoveryTrack = new FakeTrack('audio', 'mic-recover')
    let gumCall = 0
    testEnv.onGetUserMedia = async () => {
      gumCall += 1
      return new FakeStream([gumCall === 1 ? deadSwapTrack : recoveryTrack])
    }
    testEnv.onCreatePipeline = async (rt) => {
      if (rt === deadSwapTrack) {
        rt.readyState = 'ended'
        return { track: rt, rawTrack: rt, cleanup: () => {}, isFiltered: false }
      }
      const proc = new FakeTrack('audio', `proc-${rt.id}`)
      const p = { rawTrack: rt, track: proc, cleanedUp: false, cleanup() { this.cleanedUp = true; proc.stop() } }
      testEnv.pipelines.push(p)
      return p
    }

    await hook2.current.changeAudioDevice('mic-2')
    await hook2.flush()

    assert.equal(audioProd.replacedTracks.length, 0)
    assert.equal(audioProd.closed, true)
    assert.equal(deadSwapTrack.stopped, true)
    assert.equal(hook2.current.audioEnabled, false)
    assert.equal(hook2.current.localAudioTrack, null)
    assert.ok(sig2.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === audioProd.id))

    // После аварийного срыва смены устройства можно заново включить микрофон
    await hook2.current.toggleAudio()
    await hook2.flush()
    assert.equal(hook2.current.audioEnabled, true)
    assert.equal(hook2.current.localAudioTrack?.readyState, 'live')
  })

  it('closes orphan audio producer if rawAudioTrack ends during produceWithTimeout in toggleAudio and joinAndPublish', async (t) => {
    // 1. toggleAudio: rawTrack заканчивается, пока sendTransport.produce ещё в пути
    let resolveToggleProduce
    testEnv.onProduce = (tr, opts) => {
      if (opts.track.kind === 'audio') {
        return new Promise((res) => {
          resolveToggleProduce = () => res(new FakeProducer({
            id: 'prod-orphan-toggle',
            track: opts.track,
            stopTracks: opts.stopTracks,
            appData: opts.appData,
          }))
        })
      }
      return new FakeProducer({ id: 'prod-vid', track: opts.track, stopTracks: opts.stopTracks, appData: opts.appData })
    }

    const session1 = {
      roomId: 'r-produce-race-1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      deepFilterEnabled: true,
      stream: null,
    }
    const hook1 = harness.mount(() => useRoom({ session: session1 }))
    t.after(() => hook1.unmount())
    await hook1.flush()

    const rawToggle = new FakeTrack('audio', 'mic-toggle-race')
    testEnv.onGetUserMedia = async () => new FakeStream([rawToggle])
    const toggleP = hook1.current.toggleAudio()
    await hook1.flush(10)
    assert.equal(typeof resolveToggleProduce, 'function')

    rawToggle.stop()
    rawToggle.dispatchEvent(new Event('ended'))
    resolveToggleProduce()
    await toggleP
    await hook1.flush()

    const sig1 = testEnv.signalingInstances[0]
    const orphan1 = testEnv.sendTransports[0].producers[0]
    assert.equal(orphan1.closed, true)
    assert.equal(hook1.current.audioEnabled, false)
    assert.equal(hook1.current.localAudioTrack, null)
    assert.ok(sig1.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === orphan1.id))

    // 2. joinAndPublish: rawAudioTrack заканчивается во время produceWithTimeout при входе
    resetEnv()
    let resolveJoinProduce
    testEnv.onProduce = (_tr, opts) => new Promise((res) => {
      resolveJoinProduce = () => res(new FakeProducer({
        id: 'prod-orphan-join',
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      }))
    })

    const rawJoin = new FakeTrack('audio', 'mic-join-race')
    const session2 = {
      roomId: 'r-produce-race-2',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      deepFilterEnabled: true,
      stream: new FakeStream([rawJoin]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush(15)
    assert.equal(typeof resolveJoinProduce, 'function')

    rawJoin.stop()
    rawJoin.dispatchEvent(new Event('ended'))
    resolveJoinProduce()
    await hook2.flush()

    const sig2 = testEnv.signalingInstances[0]
    const orphan2 = testEnv.sendTransports[0].producers[0]
    assert.equal(hook2.current.phase, 'joined')
    assert.equal(hook2.current.audioEnabled, false)
    assert.equal(hook2.current.localAudioTrack, null)
    assert.equal(orphan2.closed, true)
    assert.ok(sig2.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === orphan2.id))
  })

  it('aborts changeAudioDevice cleanly on old/new rawTrack ended during getUserMedia or ensureAudioPipeline', async (t) => {
    // 1. oldRawTrack умирает во время getUserMedia -> новый трек сразу остановлен, пайплайн не создаётся
    const old1 = new FakeTrack('audio', 'mic-old-1')
    const new1 = new FakeTrack('audio', 'mic-new-1')
    const recover1 = new FakeTrack('audio', 'mic-rec-1')
    let resolveGum1
    let gumSeq1 = 0
    testEnv.onGetUserMedia = () => {
      gumSeq1 += 1
      if (gumSeq1 === 1) {
        return new Promise((res) => { resolveGum1 = () => res(new FakeStream([new1])) })
      }
      return Promise.resolve(new FakeStream([recover1]))
    }

    const session1 = {
      roomId: 'r-chg-old-ended',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      deepFilterEnabled: true,
      stream: new FakeStream([old1]),
    }
    const hook1 = harness.mount(() => useRoom({ session: session1 }))
    t.after(() => hook1.unmount())
    await hook1.flush()
    const pipelinesBefore = testEnv.pipelines.length

    const changeP1 = hook1.current.changeAudioDevice('mic-2')
    await hook1.flush(5)
    assert.equal(typeof resolveGum1, 'function')

    old1.stop()
    old1.dispatchEvent(new Event('ended'))
    resolveGum1()
    await changeP1
    await hook1.flush()

    assert.equal(new1.stopped, true)
    assert.equal(testEnv.pipelines.length, pipelinesBefore)
    assert.equal(hook1.current.audioEnabled, false)
    assert.equal(hook1.current.localAudioTrack, null)

    // Последующий toggleAudio запускает новый микрофон без утечки new1
    await hook1.current.toggleAudio()
    await hook1.flush()
    assert.equal(hook1.current.audioEnabled, true)
    assert.equal(new1.stopped, true)

    // 2. newRawTrack умирает во время ensureAudioPipeline -> старый трек из session.stream тоже остановлен
    resetEnv()
    const old2 = new FakeTrack('audio', 'mic-old-2')
    const new2 = new FakeTrack('audio', 'mic-new-2')
    let resolvePipe2
    let pipeCall2 = 0
    testEnv.onGetUserMedia = async () => new FakeStream([new2])
    testEnv.onCreatePipeline = (rt) => {
      pipeCall2 += 1
      if (pipeCall2 === 1) {
        const proc = new FakeTrack('audio', `proc-${rt.id}`)
        const p = { rawTrack: rt, track: proc, cleanup() { proc.stop() } }
        testEnv.pipelines.push(p)
        return Promise.resolve(p)
      }
      return new Promise((res) => {
        resolvePipe2 = () => {
          const proc = new FakeTrack('audio', `proc-${rt.id}`)
          res({ rawTrack: rt, track: proc, cleanup() { proc.stop() } })
        }
      })
    }

    const session2 = {
      roomId: 'r-chg-new-ended',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      deepFilterEnabled: true,
      stream: new FakeStream([old2]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush()

    const changeP2 = hook2.current.changeAudioDevice('mic-2')
    await hook2.flush(5)
    assert.equal(typeof resolvePipe2, 'function')

    new2.stop()
    new2.dispatchEvent(new Event('ended'))
    resolvePipe2()
    await changeP2
    await hook2.flush()

    assert.equal(new2.stopped, true)
    assert.equal(old2.stopped, true)
    assert.equal(hook2.current.audioEnabled, false)
  })

  it('preserves watchScreen selection during reconnecting and consumes or resumes after reconnect', async (t) => {
    const createdConsumers = []
    let joinCount = 0
    let serverConsumerPaused = true
    testEnv.onConsume = async (_tr, opts) => {
      const c = new FakeConsumer({
        id: opts.id,
        producerId: opts.producerId,
        kind: opts.kind,
        track: new FakeTrack(opts.kind, `rem-${opts.producerId}`),
      })
      createdConsumers.push(c)
      return c
    }
    testEnv.onSignalingRequest = async (method, data) => {
      if (method === 'join') {
        joinCount += 1
        return {
          resumed: joinCount > 1,
          transports: joinCount > 1 ? [{ id: 'tr-recv' }] : undefined,
          iceServers: [],
          rtpCapabilities: { codecs: [] },
          peers: [
            {
              id: 'p1',
              displayName: 'Eve',
              producers: [{ producerId: 'scr-1', kind: 'video', source: 'screen', paused: false }],
            },
            {
              id: 'p2',
              displayName: 'Bob',
              producers: [{ producerId: 'scr-2', kind: 'video', source: 'screen', paused: false }],
            },
          ],
        }
      }
      if (method === 'createWebRtcTransport') {
        return { id: `tr-${data.direction}`, iceParameters: {}, iceCandidates: [], dtlsParameters: {} }
      }
      if (method === 'consume') {
        return {
          id: `c-${data.producerId}`,
          producerId: data.producerId,
          peerId: data.producerId === 'scr-1' ? 'p1' : 'p2',
          kind: 'video',
          source: 'screen',
          rtpParameters: {},
          producerPaused: false,
        }
      }
      if (method === 'resumeConsumer' && data.consumerId === 'c-scr-2') {
        serverConsumerPaused = false
      }
      if (method === 'pauseConsumer' && data.consumerId === 'c-scr-2') {
        serverConsumerPaused = true
      }
      return {}
    }

    const session = { roomId: 'r-watch-reconn', displayName: 'Alice', audioEnabled: false, videoEnabled: false, stream: null }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const sig = testEnv.signalingInstances[0]
    // 1. watchScreen во время reconnecting, когда consumer для второго экрана (p2) ещё не создан
    sig.status = 'reconnecting'
    sig.opts.onStatusChange('reconnecting')
    await hook.flush()
    const reqBeforeWatch1 = sig.requests.length

    await hook.current.watchScreen('p2')
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(sig.requests.length, reqBeforeWatch1)

    // После resumed=true reconcilePeers автоматически начинает приём экрана
    sig.status = 'open'
    sig.opts.onOpen()
    await hook.flush()
    assert.equal(hook.current.phase, 'joined')
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(createdConsumers.length, 1)
    assert.equal(serverConsumerPaused, false)
    assert.ok(hook.current.remotePeers[1].tracks['screen:video'])

    // 2. unwatchScreen (пауза), затем уход в reconnecting и повторный watchScreen -> resume после реконнекта
    await hook.current.unwatchScreen('p2')
    await hook.flush()
    assert.equal(serverConsumerPaused, true)
    assert.equal(hook.current.watchedScreens.has('p2'), false)

    sig.status = 'reconnecting'
    sig.opts.onStatusChange('reconnecting')
    await hook.flush()
    const reqBeforeWatch2 = sig.requests.length

    await hook.current.watchScreen('p2')
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(sig.requests.length, reqBeforeWatch2)

    sig.status = 'open'
    sig.opts.onOpen()
    await hook.flush()
    assert.equal(hook.current.watchedScreens.has('p2'), true)
    assert.equal(createdConsumers[0].paused, false)
    assert.equal(serverConsumerPaused, false)
    assert.ok(hook.current.remotePeers[1].tracks['screen:video'])
  })

  it('keeps previous selectedDevices when changeAudioDevice or changeVideoDevice getUserMedia fails', async (t) => {
    const rawAudio = new FakeTrack('audio', 'mic-ok')
    const rawVideo = new FakeTrack('video', 'cam-ok')
    const session = {
      roomId: 'r-dev-rollback',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      devices: { micId: 'mic-1', cameraId: 'cam-1' },
      stream: new FakeStream([rawAudio, rawVideo]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    testEnv.onGetUserMedia = async () => {
      throw Object.assign(new Error('NotFoundError: device unavailable'), { name: 'NotFoundError' })
    }

    await assert.rejects(() => hook.current.changeAudioDevice('broken-mic'), /NotFoundError/)
    await assert.rejects(() => hook.current.changeVideoDevice('broken-cam'), /NotFoundError/)
    await hook.flush()

    assert.deepEqual(hook.current.selectedDevices, { micId: 'mic-1', cameraId: 'cam-1' })
  })

  it('closes orphan video producer if video track ends during produceWithTimeout in toggleVideo and joinAndPublish (PROBE_V1 / PROBE_V1b)', async (t) => {
    // 1. toggleVideo: видео-трек заканчивается, пока sendTransport.produce ещё в пути
    let resolveToggleProduce
    let prodIdx = 0
    testEnv.onProduce = (_tr, opts) => {
      prodIdx += 1
      if (prodIdx === 1) {
        return new Promise((res) => {
          resolveToggleProduce = () => res(new FakeProducer({
            id: 'prod-vid-orphan-toggle',
            track: opts.track,
            stopTracks: opts.stopTracks,
            appData: opts.appData,
          }))
        })
      }
      return new FakeProducer({
        id: `prod-vid-${prodIdx}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      })
    }

    const session1 = {
      roomId: 'r-vid-produce-race-1',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      stream: null,
    }
    const hook1 = harness.mount(() => useRoom({ session: session1 }))
    t.after(() => hook1.unmount())
    await hook1.flush()

    const vToggle = new FakeTrack('video', 'cam-toggle-race')
    const vRecover = new FakeTrack('video', 'cam-toggle-recover')
    let gumCount = 0
    testEnv.onGetUserMedia = async () => {
      gumCount += 1
      return new FakeStream([gumCount === 1 ? vToggle : vRecover])
    }

    const toggleP = hook1.current.toggleVideo()
    await hook1.flush(10)
    assert.equal(typeof resolveToggleProduce, 'function')

    vToggle.stop()
    vToggle.dispatchEvent(new Event('ended'))
    resolveToggleProduce()
    await toggleP
    await hook1.flush()

    const sig1 = testEnv.signalingInstances[0]
    const orphan1 = testEnv.sendTransports[0].producers[0]
    assert.equal(orphan1.closed, true)
    assert.equal(hook1.current.videoEnabled, false)
    assert.equal(hook1.current.localVideoTrack, null)
    assert.ok(sig1.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === orphan1.id))

    // Повторное включение камеры восстанавливает публикацию
    await hook1.current.toggleVideo()
    await hook1.flush()
    assert.equal(hook1.current.videoEnabled, true)
    assert.equal(hook1.current.localVideoTrack, vRecover)
    assert.equal(testEnv.sendTransports[0].producers.filter((p) => !p.closed).length, 1)

    // 2. joinAndPublish: видео-трек заканчивается во время produceWithTimeout при входе
    resetEnv()
    let resolveJoinProduce
    let joinProdIdx = 0
    testEnv.onProduce = (_tr, opts) => {
      joinProdIdx += 1
      if (joinProdIdx === 1) {
        return new Promise((res) => {
          resolveJoinProduce = () => res(new FakeProducer({
            id: 'prod-vid-orphan-join',
            track: opts.track,
            stopTracks: opts.stopTracks,
            appData: opts.appData,
          }))
        })
      }
      return new FakeProducer({
        id: `prod-vid-join-${joinProdIdx}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      })
    }

    const vJoin = new FakeTrack('video', 'cam-join-race')
    const session2 = {
      roomId: 'r-vid-produce-race-2',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      stream: new FakeStream([vJoin]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush(15)
    assert.equal(typeof resolveJoinProduce, 'function')

    vJoin.stop()
    vJoin.dispatchEvent(new Event('ended'))
    resolveJoinProduce()
    await hook2.flush()

    const sig2 = testEnv.signalingInstances[0]
    const orphan2 = testEnv.sendTransports[0].producers[0]
    assert.equal(hook2.current.phase, 'joined')
    assert.equal(hook2.current.videoEnabled, false)
    assert.equal(hook2.current.localVideoTrack, null)
    assert.equal(orphan2.closed, true)
    assert.ok(sig2.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === orphan2.id))

    await hook2.current.toggleVideo()
    await hook2.flush()
    assert.equal(hook2.current.videoEnabled, true)
    assert.equal(testEnv.sendTransports[0].producers.filter((p) => !p.closed).length, 1)
  })

  it('stops newTrack and preserves previous video track and selectedDevices on replaceTrack failure in changeVideoDevice (PROBE_V2 / Probe 2b)', async (t) => {
    const v1 = new FakeTrack('video', 'cam-1-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    const v3 = new FakeTrack('video', 'cam-3-track')
    const session = {
      roomId: 'r-vid-replace-fail',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      devices: { micId: '', cameraId: 'cam-1' },
      stream: new FakeStream([v1]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const videoProd = testEnv.sendTransports[0].producers[0]
    const origReplaceTrack = videoProd.replaceTrack.bind(videoProd)
    let failNextReplace = true
    videoProd.replaceTrack = async ({ track }) => {
      if (failNextReplace) {
        failNextReplace = false
        throw Object.assign(new Error('replaceTrack failed'), { name: 'InvalidStateError' })
      }
      return origReplaceTrack({ track })
    }

    let nextTrack = v2
    testEnv.onGetUserMedia = async () => new FakeStream([nextTrack])

    await assert.rejects(() => hook.current.changeVideoDevice('cam-2'), /replaceTrack failed/)
    await hook.flush()

    assert.equal(v1.stopped, false)
    assert.equal(v1.readyState, 'live')
    assert.equal(v2.stopped, true)
    assert.equal(v2.readyState, 'ended')
    assert.equal(videoProd.track, v1)
    assert.equal(hook.current.localVideoTrack, v1)
    assert.equal(hook.current.selectedDevices.cameraId, 'cam-1')

    // Повторная смена камеры на cam-3 проходит штатно и останавливает v1
    nextTrack = v3
    await hook.current.changeVideoDevice('cam-3')
    await hook.flush()

    assert.equal(v1.stopped, true)
    assert.equal(v3.stopped, false)
    assert.equal(videoProd.track, v3)
    assert.equal(hook.current.localVideoTrack, v3)
    assert.equal(hook.current.selectedDevices.cameraId, 'cam-3')
  })

  it('coalesces concurrent toggleAudio and toggleVideo calls from off state without leaking producers or deadlocking on error/remount (PROBE_V3 / PROBE_U9)', async (t) => {
    const pendingGum = []
    let failNextAudio = false
    testEnv.onGetUserMedia = (constraints) => new Promise((res, rej) => {
      if (constraints.audio && failNextAudio) {
        failNextAudio = false
        rej(new Error('NotAllowedError'))
        return
      }
      const track = new FakeTrack(constraints.audio ? 'audio' : 'video')
      pendingGum.push({ track, resolve: () => res(new FakeStream([track])) })
    })

    const session = {
      roomId: 'r-toggle-race',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: false,
      deepFilterEnabled: true,
      stream: null,
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    // 1. Ошибка getUserMedia не оставляет блокировку залипшей
    failNextAudio = true
    await hook.current.toggleAudio()
    assert.equal(hook.current.audioEnabled, false)

    // 2. Двойной клик по микрофону и камере при выключенном состоянии создаёт по одному продюсеру и треку
    const aP1 = hook.current.toggleAudio()
    const aP2 = hook.current.toggleAudio()
    const vP1 = hook.current.toggleVideo()
    const vP2 = hook.current.toggleVideo()
    await Promise.resolve()

    assert.equal(testEnv.getUserMediaCalls.length, 3) // 1 упавший audio + 1 audio + 1 video
    assert.equal(pendingGum.length, 2)

    pendingGum[0].resolve()
    pendingGum[1].resolve()
    await Promise.all([aP1, aP2, vP1, vP2])
    await hook.flush()

    const liveAudioProds = testEnv.sendTransports[0].producers.filter((p) => p.track.kind === 'audio' && !p.closed)
    const liveVideoProds = testEnv.sendTransports[0].producers.filter((p) => p.track.kind === 'video' && !p.closed)
    assert.equal(liveAudioProds.length, 1)
    assert.equal(liveVideoProds.length, 1)
    assert.equal(testEnv.sendTransports[0].producers.length, 2)
    assert.equal(testEnv.pipelines.length, 1)
    assert.equal(testEnv.pipelines[0].cleanedUp, false)
    assert.equal(hook.current.audioEnabled, true)
    assert.equal(hook.current.videoEnabled, true)

    // 3. StrictMode remount во время toggleVideo/toggleAudio сбрасывает блокировку и не мешает mount2
    resetEnv()
    const strictResolvers = []
    const strictTracks = []
    testEnv.onGetUserMedia = (constraints) => new Promise((res) => {
      const track = new FakeTrack(constraints.audio ? 'audio' : 'video')
      strictTracks.push(track)
      strictResolvers.push(() => res(new FakeStream([track])))
    })

    const hook2 = harness.mount(() => useRoom({ session }))
    t.after(() => hook2.unmount())
    await hook2.flush()

    const mount1Vid = hook2.current.toggleVideo()
    await Promise.resolve()
    assert.equal(strictResolvers.length, 1)

    harness.unmountEffectsOnly()
    harness.mountEffectOnlyKeepRefs(() => useRoom({ session }))
    await hook2.flush()

    const mount2Vid = hook2.current.toggleVideo()
    await Promise.resolve()
    assert.equal(strictResolvers.length, 2)

    strictResolvers[0]()
    strictResolvers[1]()
    await Promise.all([mount1Vid, mount2Vid])
    await hook2.flush()

    assert.equal(strictTracks[0].stopped, true)
    assert.equal(strictTracks[1].stopped, false)
    assert.equal(testEnv.sendTransports[1].producers.filter((p) => !p.closed).length, 1)
    assert.equal(hook2.current.videoEnabled, true)
  })

  it('re-publishes new camera and mic tracks when changeVideoDevice/changeAudioDevice run during joinAndPublish produceWithTimeout (PROBE_V2f / PROBE_A_JOIN_RACE / Stress 4b)', async (t) => {
    // 1. Stress 4b / PROBE_V2f: смена камеры во время produceWithTimeout при полном re-join
    const v1 = new FakeTrack('video', 'cam-1-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    let resolveRejoinProduce
    let prodCount = 0
    testEnv.onProduce = (_tr, opts) => {
      prodCount += 1
      if (prodCount === 2) {
        return new Promise((res) => {
          resolveRejoinProduce = () => res(new FakeProducer({
            id: `prod-${prodCount}`,
            track: opts.track,
            stopTracks: opts.stopTracks,
            appData: opts.appData,
          }))
        })
      }
      return Promise.resolve(new FakeProducer({
        id: `prod-${prodCount}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      }))
    }
    testEnv.onGetUserMedia = async () => new FakeStream([v2])

    const session1 = {
      roomId: 'r-v2f',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      devices: { micId: '', cameraId: 'cam-1' },
      stream: new FakeStream([v1]),
    }
    const hook1 = harness.mount(() => useRoom({ session: session1 }))
    t.after(() => hook1.unmount())
    await hook1.flush()
    assert.equal(hook1.current.phase, 'joined')

    const sig1 = testEnv.signalingInstances[0]
    sig1.opts.onNotification('mediaStalled', {})
    await hook1.flush(10)
    assert.equal(typeof resolveRejoinProduce, 'function')

    await hook1.current.changeVideoDevice('cam-2')
    await hook1.flush(5)
    resolveRejoinProduce()
    await hook1.flush(15)

    assert.equal(hook1.current.phase, 'joined')
    assert.equal(hook1.current.videoEnabled, true)
    assert.equal(hook1.current.localVideoTrack, v2)
    assert.equal(hook1.current.selectedDevices.cameraId, 'cam-2')
    assert.equal(v1.stopped, true)
    assert.equal(v2.stopped, false)
    const liveVidProds = testEnv.sendTransports[1].producers.filter((p) => !p.closed && p.track.kind === 'video')
    assert.equal(liveVidProds.length, 1)
    assert.equal(liveVidProds[0].track, v2)

    // Последующий toggleVideo останавливает v2 и закрывает продюсер
    await hook1.current.toggleVideo()
    await hook1.flush(5)
    assert.equal(hook1.current.videoEnabled, false)
    assert.equal(liveVidProds[0].closed, true)
    assert.equal(v2.stopped, true)

    // 2. PROBE_A_JOIN_RACE: смена микрофона во время produceWithTimeout в joinAndPublish
    resetEnv()
    const a1 = new FakeTrack('audio', 'mic-1-track')
    const a2 = new FakeTrack('audio', 'mic-2-track')
    let resolveAudioProduce
    let audioProdCount = 0
    testEnv.onProduce = (_tr, opts) => {
      audioProdCount += 1
      if (audioProdCount === 1) {
        return new Promise((res) => {
          resolveAudioProduce = () => res(new FakeProducer({
            id: `aprod-${audioProdCount}`,
            track: opts.track,
            stopTracks: opts.stopTracks,
            appData: opts.appData,
          }))
        })
      }
      return Promise.resolve(new FakeProducer({
        id: `aprod-${audioProdCount}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      }))
    }
    testEnv.onGetUserMedia = async () => new FakeStream([a2])

    const session2 = {
      roomId: 'r-ajoin-race',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      devices: { micId: 'mic-1', cameraId: '' },
      stream: new FakeStream([a1]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush(10)
    assert.equal(typeof resolveAudioProduce, 'function')

    await hook2.current.changeAudioDevice('mic-2')
    await hook2.flush(5)
    resolveAudioProduce()
    await hook2.flush(15)

    assert.equal(hook2.current.phase, 'joined')
    assert.equal(hook2.current.audioEnabled, true)
    assert.equal(hook2.current.selectedDevices.micId, 'mic-2')
    assert.equal(a1.stopped, true)
    assert.equal(a2.stopped, false)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(testEnv.pipelines[1].cleanedUp, false)
    assert.equal(hook2.current.localAudioTrack, testEnv.pipelines[1].track)
    const liveAudProds = testEnv.sendTransports[0].producers.filter((p) => !p.closed && p.track.kind === 'audio')
    assert.equal(liveAudProds.length, 1)
    assert.equal(liveAudProds[0].track, testEnv.pipelines[1].track)
  })

  it('propagates newTrack to recreated producer when changeVideoDevice/changeAudioDevice replaceTrack spans full re-join (Stress 4c)', async (t) => {
    // 1. oldProducer.replaceTrack резолвится после полного re-join
    const v1 = new FakeTrack('video', 'cam-1-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    let resolveOldReplace
    let vidProdIdx = 0
    testEnv.onProduce = (_tr, opts) => {
      vidProdIdx += 1
      const p = new FakeProducer({
        id: `vprod-${vidProdIdx}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      })
      if (vidProdIdx === 1) {
        p.replaceTrack = ({ track }) => new Promise((res) => {
          resolveOldReplace = () => {
            p.replacedTracks.push(track)
            p.track = track
            res()
          }
        })
      }
      return Promise.resolve(p)
    }
    testEnv.onGetUserMedia = async () => new FakeStream([v2])

    const session1 = {
      roomId: 'r-stress-4c-resolve',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      devices: { micId: '', cameraId: 'cam-1' },
      stream: new FakeStream([v1]),
    }
    const hook1 = harness.mount(() => useRoom({ session: session1 }))
    t.after(() => hook1.unmount())
    await hook1.flush()

    const changeP1 = hook1.current.changeVideoDevice('cam-2')
    await hook1.flush(5)
    assert.equal(typeof resolveOldReplace, 'function')

    testEnv.signalingInstances[0].opts.onNotification('mediaStalled', {})
    await hook1.flush(15)
    assert.equal(testEnv.sendTransports.length, 2)
    const newProd1 = testEnv.sendTransports[1].producers.find((p) => !p.closed)
    assert.ok(newProd1)

    resolveOldReplace()
    await changeP1
    await hook1.flush()

    assert.equal(hook1.current.videoEnabled, true)
    assert.equal(hook1.current.localVideoTrack, v2)
    assert.equal(hook1.current.selectedDevices.cameraId, 'cam-2')
    assert.equal(v1.stopped, true)
    assert.equal(v2.stopped, false)
    assert.equal(newProd1.track, v2)
    assert.equal(newProd1.track.stopped, false)

    // 2. oldProducer.replaceTrack отклоняется из-за закрытия старого продюсера при полном re-join (video и audio)
    resetEnv()
    const v3 = new FakeTrack('video', 'cam-3-track')
    const v4 = new FakeTrack('video', 'cam-4-track')
    const a3 = new FakeTrack('audio', 'mic-3-track')
    const a4 = new FakeTrack('audio', 'mic-4-track')
    let rejectOldVidReplace
    let rejectOldAudReplace
    let prodIdx2 = 0
    testEnv.onProduce = (_tr, opts) => {
      prodIdx2 += 1
      const p = new FakeProducer({
        id: `prod2-${prodIdx2}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      })
      if (prodIdx2 === 1) {
        p.replaceTrack = () => new Promise((_res, rej) => { rejectOldAudReplace = rej })
      } else if (prodIdx2 === 2) {
        p.replaceTrack = () => new Promise((_res, rej) => { rejectOldVidReplace = rej })
      }
      return Promise.resolve(p)
    }
    testEnv.onGetUserMedia = async (c) => new FakeStream([c.audio ? a4 : v4])

    const session2 = {
      roomId: 'r-stress-4c-reject',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      devices: { micId: 'mic-3', cameraId: 'cam-3' },
      stream: new FakeStream([a3, v3]),
    }
    const hook2 = harness.mount(() => useRoom({ session: session2 }))
    t.after(() => hook2.unmount())
    await hook2.flush()

    const audChangeP = hook2.current.changeAudioDevice('mic-4')
    const vidChangeP = hook2.current.changeVideoDevice('cam-4')
    await hook2.flush(5)
    assert.equal(typeof rejectOldAudReplace, 'function')
    assert.equal(typeof rejectOldVidReplace, 'function')

    testEnv.signalingInstances[0].opts.onNotification('mediaStalled', {})
    await hook2.flush(15)
    assert.equal(testEnv.sendTransports.length, 2)
    const newAudProd = testEnv.sendTransports[1].producers.find((p) => !p.closed && p.track.kind === 'audio')
    const newVidProd = testEnv.sendTransports[1].producers.find((p) => !p.closed && p.track.kind === 'video')
    assert.ok(newAudProd)
    assert.ok(newVidProd)

    rejectOldAudReplace(new Error('InvalidStateError: producer closed'))
    rejectOldVidReplace(new Error('InvalidStateError: producer closed'))
    await Promise.all([audChangeP, vidChangeP])
    await hook2.flush()

    assert.equal(hook2.current.audioEnabled, true)
    assert.equal(hook2.current.videoEnabled, true)
    assert.equal(hook2.current.localVideoTrack, v4)
    assert.equal(newVidProd.track, v4)
    assert.equal(newVidProd.track.stopped, false)
    assert.equal(v3.stopped, true)
    assert.equal(a3.stopped, true)
    assert.equal(a4.stopped, false)
    assert.equal(newAudProd.track, hook2.current.localAudioTrack)
    assert.equal(newAudProd.track.stopped, false)
  })

  it('cleans up video state when newTrack ends mid-replaceTrack and rollback replaceTrack rejects (PROBE_V2g)', async (t) => {
    const v1 = new FakeTrack('video', 'cam-1-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    const v3 = new FakeTrack('video', 'cam-3-track')
    const session = {
      roomId: 'r-v2g',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      devices: { micId: '', cameraId: 'cam-1' },
      stream: new FakeStream([v1]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const videoProd = testEnv.sendTransports[0].producers[0]
    let replaceCall = 0
    videoProd.replaceTrack = async ({ track }) => {
      replaceCall += 1
      if (replaceCall === 1) {
        videoProd.track = track
        track.stop()
        return
      }
      throw new Error('rollback failed')
    }

    let gumCall = 0
    testEnv.onGetUserMedia = async () => {
      gumCall += 1
      return new FakeStream([gumCall === 1 ? v2 : v3])
    }

    await assert.rejects(() => hook.current.changeVideoDevice('cam-2'), /Камера отключена/)
    await hook.flush()

    assert.equal(videoProd.closed, true)
    assert.equal(hook.current.videoEnabled, false)
    assert.equal(hook.current.localVideoTrack, null)
    assert.equal(v1.stopped, true)
    assert.equal(v2.stopped, true)
    const sig = testEnv.signalingInstances[0]
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === videoProd.id))

    // Повторное включение камеры восстанавливает публикацию
    await hook.current.toggleVideo()
    await hook.flush()
    assert.equal(hook.current.videoEnabled, true)
    assert.equal(hook.current.localVideoTrack, v3)
    assert.equal(testEnv.sendTransports[0].producers.filter((p) => !p.closed).length, 1)
  })

  it('stops hardware tracks and closes producers on toggle OFF, then re-acquires with ideal deviceId on toggle ON', async (t) => {
    const a1 = new FakeTrack('audio', 'mic-1-track')
    const v1 = new FakeTrack('video', 'cam-1-track')
    const a2 = new FakeTrack('audio', 'mic-2-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    testEnv.onGetUserMedia = async (constraints) => {
      if (constraints.audio) return new FakeStream([a2])
      if (constraints.video) return new FakeStream([v2])
      return new FakeStream([])
    }

    const session = {
      roomId: 'r-hw-toggle',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      deepFilterEnabled: true,
      devices: { micId: 'mic-1', cameraId: 'cam-1' },
      stream: new FakeStream([a1, v1]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const sig = testEnv.signalingInstances[0]
    const [audioProd1, videoProd1] = testEnv.sendTransports[0].producers

    await hook.current.toggleAudio()
    await hook.current.toggleVideo()
    await hook.flush()

    assert.equal(hook.current.audioEnabled, false)
    assert.equal(hook.current.videoEnabled, false)
    assert.equal(hook.current.localAudioTrack, null)
    assert.equal(hook.current.localVideoTrack, null)
    assert.equal(a1.stopped, true)
    assert.equal(v1.stopped, true)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)
    assert.equal(audioProd1.closed, true)
    assert.equal(videoProd1.closed, true)
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === audioProd1.id))
    assert.ok(sig.requests.some((r) => r.method === 'closeProducer' && r.data.producerId === videoProd1.id))

    await hook.current.toggleAudio()
    await hook.current.toggleVideo()
    await hook.flush()

    assert.equal(hook.current.audioEnabled, true)
    assert.equal(hook.current.videoEnabled, true)
    assert.equal(testEnv.getUserMediaCalls.length, 2)
    assert.deepEqual(testEnv.getUserMediaCalls[0].audio.deviceId, { ideal: 'mic-1' })
    assert.deepEqual(testEnv.getUserMediaCalls[1].video.deviceId, { ideal: 'cam-1' })
    const liveProds = testEnv.sendTransports[0].producers.filter((p) => !p.closed)
    assert.equal(liveProds.length, 2)
    assert.equal(hook.current.localVideoTrack, v2)
  })

  it('skips getUserMedia in changeVideoDevice while camera is OFF and applies new deviceId on toggleVideo ON (Probe 6a)', async (t) => {
    const v1 = new FakeTrack('video', 'cam-1-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    testEnv.onGetUserMedia = async () => new FakeStream([v2])

    const session = {
      roomId: 'r-probe-6a',
      displayName: 'Alice',
      audioEnabled: false,
      videoEnabled: true,
      devices: { micId: '', cameraId: 'cam-1' },
      stream: new FakeStream([v1]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    const prod = testEnv.sendTransports[0].producers[0]
    await hook.current.toggleVideo()
    assert.equal(hook.current.videoEnabled, false)
    assert.equal(v1.stopped, true)
    assert.equal(prod.closed, true)
    assert.equal(hook.current.localVideoTrack, null)

    await hook.current.changeVideoDevice('cam-2')
    assert.equal(testEnv.getUserMediaCalls.length, 0)
    assert.equal(hook.current.selectedDevices.cameraId, 'cam-2')

    await hook.current.toggleVideo()
    await hook.flush()

    assert.equal(hook.current.videoEnabled, true)
    assert.equal(hook.current.localVideoTrack, v2)
    assert.deepEqual(testEnv.getUserMediaCalls[0], { video: { deviceId: { ideal: 'cam-2' } } })
    const liveVidProds = testEnv.sendTransports[0].producers.filter((p) => !p.closed)
    assert.equal(liveVidProds.length, 1)
    assert.equal(liveVidProds[0].track, v2)
    assert.equal(v2.enabled, true)
  })

  it('aborts changeAudioDevice and closes orphan producer when toggleAudio OFF runs during produceWithTimeout (TOGGLE_DURING_CHANGE_PRODUCE)', async (t) => {
    const a1 = new FakeTrack('audio', 'mic-1-track')
    const a2 = new FakeTrack('audio', 'mic-2-track')
    let resolveJoinProduce
    let resolvePipeline2
    let resolveChangeProduce
    let prodCall = 0
    let pipelineCall = 0

    testEnv.onCreatePipeline = (rawTrack) => {
      pipelineCall += 1
      const callNo = pipelineCall
      const processedTrack = new FakeTrack('audio', `proc-${rawTrack.id}`)
      const p = {
        rawTrack,
        track: processedTrack,
        cleanedUp: false,
        setEnabledCalls: [],
        setEnabled(v) { this.setEnabledCalls.push(v) },
        async setLevel() {},
        cleanup() { this.cleanedUp = true; processedTrack.stop() },
      }
      testEnv.pipelines.push(p)
      if (callNo === 1) return Promise.resolve(p)
      return new Promise((res) => { resolvePipeline2 = () => res(p) })
    }
    testEnv.onGetUserMedia = async () => new FakeStream([a2])
    testEnv.onProduce = (_tr, opts) => {
      prodCall += 1
      const callNo = prodCall
      return new Promise((res) => {
        const finish = () => res(new FakeProducer({
          id: `aprod-${callNo}`,
          track: opts.track,
          stopTracks: opts.stopTracks,
          appData: opts.appData,
        }))
        if (callNo === 1) resolveJoinProduce = finish
        else resolveChangeProduce = finish
      })
    }

    const session = {
      roomId: 'r-toggle-change-produce',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: false,
      devices: { micId: 'mic-1', cameraId: '' },
      stream: new FakeStream([a1]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush(15)
    assert.equal(typeof resolveJoinProduce, 'function')

    // смена микрофона сбрасывает старый пайплайн (proc-a1 -> ended) и ждёт pipeline2
    const changeP = hook.current.changeAudioDevice('mic-2')
    await hook.flush(5)
    assert.equal(typeof resolvePipeline2, 'function')

    // joinAndPublish завершается без аудио-продюсера, т.к. proc-a1 остановлен сменой пайплайна
    resolveJoinProduce()
    await hook.flush(15)
    assert.equal(hook.current.phase, 'joined')

    // changeAudioDevice переходит в produceWithTimeout (prodCall === 2) с пустым webcam:audio
    resolvePipeline2()
    await hook.flush(10)
    assert.equal(typeof resolveChangeProduce, 'function')

    // Выключение микрофона во время produceWithTimeout должно остановить a2 и закрыть осиротевший продюсер
    await hook.current.toggleAudio()
    resolveChangeProduce()
    await changeP
    await hook.flush(10)

    assert.equal(hook.current.audioEnabled, false)
    assert.equal(hook.current.localAudioTrack, null)
    assert.equal(a1.stopped, true)
    assert.equal(a2.stopped, true)
    assert.equal(testEnv.pipelines[1].cleanedUp, true)
    assert.equal(testEnv.getUserMediaCalls.length, 1)
    const liveAudProds = testEnv.sendTransports[0].producers.filter((p) => !p.closed && p.track.kind === 'audio')
    assert.equal(liveAudProds.length, 0)
    assert.ok(testEnv.signalingInstances[0].requests.some((r) => r.method === 'closeProducer' && r.data.producerId === 'aprod-2'))
  })

  it('prevents joinAndPublish convergence loop from reverting slow changeVideoDevice replaceTrack to v1 (Probe 6b)', async (t) => {
    const a1 = new FakeTrack('audio', 'mic-1-track')
    const v1 = new FakeTrack('video', 'cam-1-track')
    const v2 = new FakeTrack('video', 'cam-2-track')
    let resolveNewProdV2
    let resolveRejoinAudio
    let interceptRejoinAudio = false
    let prodIdx = 0

    testEnv.onProduce = (_tr, opts) => {
      prodIdx += 1
      const callNo = prodIdx
      const p = new FakeProducer({
        id: `prod-6b-${callNo}`,
        track: opts.track,
        stopTracks: opts.stopTracks,
        appData: opts.appData,
      })
      if (callNo === 4) {
        p.replaceTrack = ({ track }) => {
          p.replacedTracks.push(track)
          p.track = track
          if (track === v2) {
            return new Promise((res) => { resolveNewProdV2 = res })
          }
          return Promise.resolve()
        }
      }
      if (interceptRejoinAudio && callNo === 5) {
        return new Promise((res) => { resolveRejoinAudio = () => res(p) })
      }
      return Promise.resolve(p)
    }
    testEnv.onGetUserMedia = async () => new FakeStream([v2])

    const session = {
      roomId: 'r-probe-6b',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      devices: { micId: 'mic-1', cameraId: 'cam-1' },
      stream: new FakeStream([a1, v1]),
    }
    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()

    interceptRejoinAudio = true
    testEnv.signalingInstances[0].opts.onNotification('mediaStalled', {})
    await hook.flush(15)
    // Имитируем случай, когда цикл сходимости повторно публикует аудио-трек
    testEnv.sendTransports[1].producers.find((p) => p.track.kind === 'audio').close()
    await hook.flush(5)
    // Запускаем медленный replaceTrack(v2), пока новый join активен
    const changeP = hook.current.changeVideoDevice('cam-2')
    await hook.flush(10)
    const newProd = testEnv.sendTransports[1].producers.find((p) => !p.closed && p.track.kind === 'video')
    assert.ok(newProd)
    assert.equal(typeof resolveNewProdV2, 'function')

    if (resolveRejoinAudio) resolveRejoinAudio()
    resolveNewProdV2()
    await changeP
    await hook.flush(15)

    assert.equal(hook.current.phase, 'joined')
    assert.equal(hook.current.localVideoTrack, v2)
    assert.equal(newProd.track, v2)
    assert.equal(newProd.track.stopped, false)
    assert.equal(v1.stopped, true)
    assert.equal(v2.stopped, false)
    assert.deepEqual(newProd.replacedTracks, [v2])
  })

  it('detachMediaForPreJoin preserves live raw audio/video tracks across unmount and omits turned-off kinds', async (t) => {
    const a1 = new FakeTrack('audio', 'mic-handoff')
    const v1 = new FakeTrack('video', 'cam-handoff')
    const session = {
      roomId: 'r-handoff',
      displayName: 'Alice',
      audioEnabled: true,
      videoEnabled: true,
      deepFilterEnabled: true,
      devices: { micId: 'mic-1', cameraId: 'cam-1' },
      stream: new FakeStream([a1, v1]),
    }

    const hook = harness.mount(() => useRoom({ session }))
    t.after(() => hook.unmount())
    await hook.flush()
    await hook.current.toggleScreenShare()
    await hook.flush()

    const handoff = hook.current.detachMediaForPreJoin()
    assert.equal(handoff.audioTrack, a1)
    assert.equal(handoff.videoTrack, v1)
    assert.equal(handoff.audioEnabled, true)
    assert.equal(handoff.videoEnabled, true)
    assert.equal(handoff.deepFilterEnabled, true)
    assert.deepEqual(handoff.devices, { micId: 'mic-1', cameraId: 'cam-1' })

    hook.unmount()
    assert.equal(a1.stopped, false)
    assert.equal(v1.stopped, false)
    assert.equal(testEnv.pipelines[0].cleanedUp, true)

    // Если камера была выключена, detachMediaForPreJoin возвращает только живой микрофон
    resetEnv()
    const a2 = new FakeTrack('audio', 'mic-only')
    const v2 = new FakeTrack('video', 'cam-off')
    const hook2 = harness.mount(() => useRoom({
      session: {
        roomId: 'r-handoff-2',
        displayName: 'Alice',
        audioEnabled: true,
        videoEnabled: true,
        stream: new FakeStream([a2, v2]),
      },
    }))
    t.after(() => hook2.unmount())
    await hook2.flush()
    await hook2.current.toggleVideo()
    assert.equal(v2.stopped, true)

    const handoff2 = hook2.current.detachMediaForPreJoin()
    assert.equal(handoff2.audioTrack, a2)
    assert.equal(handoff2.videoTrack, null)
    assert.equal(handoff2.audioEnabled, true)
    assert.equal(handoff2.videoEnabled, false)
    hook2.unmount()
    assert.equal(a2.stopped, false)
  })
})
