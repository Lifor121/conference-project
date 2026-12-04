import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

const {
  createAudioSinkController,
  isAutoplayBlocked,
  subscribeAutoplayBlocked,
  unlockAutoplayAudio,
} = await import('../src/audio/audioSink.js')

let env = {}

function createFakeAudioEl() {
  return {
    srcObject: null,
    volume: 1,
    muted: false,
    playCalls: 0,
    play() {
      this.playCalls += 1
      return env.onPlay(this)
    },
  }
}

function setupEnv({ ctxState = 'running' } = {}) {
  class FakeGain {
    constructor() {
      this.gain = { value: 1 }
      this.disconnected = false
    }
    connect() {}
    disconnect() { this.disconnected = true }
  }

  class FakeSource {
    constructor() { this.disconnected = false }
    connect() {}
    disconnect() { this.disconnected = true }
  }

  class FakeAudioContext extends EventTarget {
    constructor() {
      super()
      this.state = ctxState
      this.closed = false
      this.resumeCalls = 0
      this.sources = []
      this.gains = []
      env.contexts.push(this)
    }
    createMediaStreamSource() {
      const s = new FakeSource()
      this.sources.push(s)
      return s
    }
    createGain() {
      const g = new FakeGain()
      this.gains.push(g)
      return g
    }
    resume() {
      this.resumeCalls += 1
      if (env.allowCtxResume) {
        this.state = 'running'
        this.dispatchEvent(new Event('statechange'))
      }
      return Promise.resolve()
    }
    close() {
      this.closed = true
      this.state = 'closed'
      return Promise.resolve()
    }
  }

  globalThis.window = { AudioContext: FakeAudioContext }
  globalThis.MediaStream = class FakeMediaStream {
    constructor(tracks) { this.tracks = tracks }
  }

  env = {
    contexts: [],
    allowCtxResume: ctxState === 'running',
    onPlay: () => Promise.resolve(),
  }
}

describe('audioSink', () => {
  beforeEach(() => setupEnv())

  it('shares one ref-counted AudioContext across boosted sinks and closes at refcount 0 (M7 #2)', () => {
    const el1 = createFakeAudioEl()
    const el2 = createFakeAudioEl()
    const c1 = createAudioSinkController(el1, { id: 't1' })
    const c2 = createAudioSinkController(el2, { id: 't2' })

    c1.start()
    c2.start()
    c1.setLevel({ volume: 100, muted: false })
    c2.setLevel({ volume: 80, muted: false })
    assert.equal(env.contexts.length, 0)

    c1.setLevel({ volume: 150, muted: false })
    c2.setLevel({ volume: 180, muted: false })
    assert.equal(env.contexts.length, 1)
    const ctx = env.contexts[0]
    assert.equal(ctx.gains.length, 2)
    assert.equal(ctx.gains[0].gain.value, 1.5)
    assert.equal(ctx.gains[1].gain.value, 1.8)
    assert.equal(el1.muted, true)
    assert.equal(el2.muted, true)

    // Снижение громкости <=100% отключает ноды первого синка, но оставляет общий контекст открытым для второго
    c1.setLevel({ volume: 80, muted: false })
    assert.equal(ctx.sources[0].disconnected, true)
    assert.equal(ctx.gains[0].disconnected, true)
    assert.equal(ctx.closed, false)
    assert.equal(el1.volume, 0.8)
    assert.equal(el1.muted, false)

    // Второй синк сбрасывает громкость/уничтожается -> refcount=0 -> контекст закрыт
    c2.setLevel({ volume: 160, muted: true })
    assert.equal(ctx.gains[1].gain.value, 0)
    c2.destroy()
    assert.equal(ctx.closed, true)

    c1.destroy()
  })

  it('detects NotAllowedError, ignores AbortError, and recovers synchronously on unlockAutoplayAudio (M7 #2)', async () => {
    const events = []
    const unsub = subscribeAutoplayBlocked((val) => events.push(val))

    const elAbort = createFakeAudioEl()
    env.onPlay = () => Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    const cAbort = createAudioSinkController(elAbort, { id: 'ta' })
    cAbort.start()
    await Promise.resolve()
    assert.equal(isAutoplayBlocked(), false)
    cAbort.destroy()

    const el = createFakeAudioEl()
    let rejectNext = true
    env.onPlay = (audioEl) => {
      if (rejectNext && !audioEl.muted) {
        return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }))
      }
      return Promise.resolve()
    }
    const c = createAudioSinkController(el, { id: 't1' })
    c.start()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(isAutoplayBlocked(), true)
    assert.equal(el.muted, true)

    rejectNext = false
    unlockAutoplayAudio()
    // Синхронное снятие mute происходит сразу внутри обработчика жеста
    assert.equal(el.muted, false)
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    assert.equal(isAutoplayBlocked(), false)
    assert.ok(events.includes(true))
    assert.equal(events.at(-1), false)

    c.destroy()
    unsub()
  })

  it('surfaces suspended AudioContext on >100% gain and clears on gesture resume (M7 #2)', async () => {
    setupEnv({ ctxState: 'suspended' })
    const el = createFakeAudioEl()
    const c = createAudioSinkController(el, { id: 't1' })
    c.start()
    c.setLevel({ volume: 140, muted: false })
    await Promise.resolve()

    assert.equal(isAutoplayBlocked(), true)

    env.allowCtxResume = true
    unlockAutoplayAudio()
    await Promise.resolve()
    assert.equal(isAutoplayBlocked(), false)

    c.destroy()
  })

  it('keeps blockedControllers and muted state consistent when unlockSync play rejects with AbortError', async () => {
    const el = createFakeAudioEl()
    el.paused = false
    let mode = 'NotAllowedError'
    env.onPlay = (audioEl) => {
      if (!audioEl.muted && mode === 'NotAllowedError') {
        return Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }))
      }
      if (!audioEl.muted && mode === 'AbortError') {
        return Promise.reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      }
      return Promise.resolve()
    }

    const c = createAudioSinkController(el, { id: 't-abort' })
    c.start()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(isAutoplayBlocked(), true)

    // AbortError при активном воспроизведении (el.paused=false): контроллер снят из blockedControllers
    mode = 'AbortError'
    unlockAutoplayAudio()
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    assert.equal(el.muted, false)
    assert.equal(isAutoplayBlocked(), false)

    // Повторная блокировка и AbortError при el.paused=true: возвращаем muted=true и blocked=true
    mode = 'NotAllowedError'
    c.start()
    await Promise.resolve()
    await Promise.resolve()
    assert.equal(isAutoplayBlocked(), true)

    mode = 'AbortError'
    el.paused = true
    unlockAutoplayAudio()
    for (let i = 0; i < 6; i += 1) await Promise.resolve()
    assert.equal(el.muted, true)
    assert.equal(isAutoplayBlocked(), true)

    c.destroy()
  })
})
