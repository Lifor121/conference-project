import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

function createHookHarness() {
  let active = null
  let cursor = { state: 0, effect: 0 }

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  function runRender(inst) {
    if (!inst.mounted) return
    active = inst
    cursor = { state: 0, effect: 0 }
    inst.latestResult = inst.renderFn()
    active = null
    for (const slot of inst.effectSlots) {
      if (slot.pending) {
        slot.pending = false
        slot.cleanup?.()
        slot.cleanup = slot.fn() ?? null
      }
    }
  }

  const reactMock = {
    useState(initial) {
      const inst = active
      const idx = cursor.state++
      if (!(idx in inst.stateSlots)) {
        inst.stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(inst.stateSlots[idx]) : updater
        if (!Object.is(inst.stateSlots[idx], next)) {
          inst.stateSlots[idx] = next
          if (inst.mounted) queueMicrotask(() => runRender(inst))
        }
      }
      return [inst.stateSlots[idx], setState]
    },
    useEffect(fn, deps) {
      const inst = active
      const idx = cursor.effect++
      const prev = inst.effectSlots[idx]
      if (!prev) {
        inst.effectSlots[idx] = { fn, deps, pending: true, cleanup: null }
      } else if (depsChanged(prev.deps, deps)) {
        prev.fn = fn
        prev.deps = deps
        prev.pending = true
      }
    },
  }

  return {
    reactMock,
    mount(fn) {
      const inst = {
        stateSlots: [],
        effectSlots: [],
        renderFn: fn,
        latestResult: null,
        mounted: true,
      }
      runRender(inst)
      return {
        get current() { return inst.latestResult },
        unmount() {
          inst.mounted = false
          for (const slot of inst.effectSlots) {
            slot.cleanup?.()
            slot.cleanup = null
          }
        },
      }
    },
  }
}

const harness = createHookHarness()
mock.module('react', { exports: harness.reactMock })

const { useAudioActivity } = await import('../src/room/useAudioActivity.js')

let testEnv = {}

function setupEnv({ initialState = 'running' } = {}) {
  const win = new EventTarget()
  win.listenerCounts = new Map()
  const origAdd = win.addEventListener.bind(win)
  const origRemove = win.removeEventListener.bind(win)
  win.addEventListener = (t, fn, o) => {
    win.listenerCounts.set(t, (win.listenerCounts.get(t) ?? 0) + 1)
    origAdd(t, fn, o)
  }
  win.removeEventListener = (t, fn, o) => {
    win.listenerCounts.set(t, Math.max(0, (win.listenerCounts.get(t) ?? 0) - 1))
    origRemove(t, fn, o)
  }

  class FakeAudioContext {
    constructor() {
      this.sampleRate = 48000
      this.state = initialState
      this.resumeCalls = 0
      this.sources = []
      this.analysers = []
      testEnv.contexts.push(this)
    }
    resume() {
      this.resumeCalls += 1
      if (testEnv.allowResume) {
        this.state = 'running'
        return Promise.resolve()
      }
      return Promise.reject(new Error('NotAllowedError'))
    }
    close() {
      this.state = 'closed'
      return Promise.resolve()
    }
    createMediaStreamSource() {
      const s = { disconnected: false, connect() {}, disconnect() { this.disconnected = true } }
      this.sources.push(s)
      return s
    }
    createAnalyser() {
      const a = {
        fftSize: 128,
        frequencyBinCount: 64,
        smoothingTimeConstant: 0.3,
        getByteFrequencyData: (buf) => {
          buf.fill(0)
          testEnv.fillBins?.(buf)
        },
      }
      this.analysers.push(a)
      return a
    }
  }

  win.AudioContext = FakeAudioContext
  globalThis.window = win
  globalThis.MediaStream = class FakeMediaStream {
    constructor(tracks) { this.tracks = tracks }
  }

  testEnv = {
    win,
    contexts: [],
    allowResume: initialState === 'running',
    fillBins: null,
  }
}

describe('useAudioActivity', () => {
  beforeEach(() => setupEnv())
  afterEach(() => {
    // Сбрасываем модульный sharedAudioContext в closed между тестами
    for (const ctx of testEnv.contexts) ctx.close()
  })

  it('attaches a single gesture resume listener when suspended and detaches on click (M6 #5)', async () => {
    setupEnv({ initialState: 'suspended' })
    const t1 = { kind: 'audio', readyState: 'live' }
    const t2 = { kind: 'audio', readyState: 'live' }

    const h1 = harness.mount(() => useAudioActivity(t1, true))
    const h2 = harness.mount(() => useAudioActivity(t2, true))

    assert.equal(testEnv.contexts.length, 1)
    assert.equal(testEnv.win.listenerCounts.get('click'), 1)
    assert.equal(testEnv.win.listenerCounts.get('keydown'), 1)

    testEnv.allowResume = true
    testEnv.win.dispatchEvent(new Event('click'))
    await Promise.resolve()

    assert.equal(testEnv.contexts[0].state, 'running')
    assert.equal(testEnv.win.listenerCounts.get('click'), 0)
    assert.equal(testEnv.win.listenerCounts.get('keydown'), 0)

    h1.unmount()
    h2.unmount()
  })

  it('ignores DC bin 0 and >4kHz noise while detecting voice-band energy (M6 #5)', async (t) => {
    t.mock.timers.enable({ apis: ['setInterval', 'Date'] })
    const track = { kind: 'audio', readyState: 'live' }
    const h = harness.mount(() => useAudioActivity(track, true, 16))

    // Высокочастотный шум (>4.5 кГц, бины 12..63) + фон 50 Гц (бин 0) не должны включать индикатор речи
    testEnv.fillBins = (buf) => {
      buf[0] = 240
      for (let i = 12; i < buf.length; i += 1) buf[i] = 220
    }
    for (let i = 0; i < 6; i += 1) {
      t.mock.timers.tick(90)
      await Promise.resolve()
    }
    assert.equal(h.current, false)

    // Энергия в голосовом диапазоне (бины 1..9) включает индикатор речи
    testEnv.fillBins = (buf) => {
      for (let i = 1; i <= 9; i += 1) buf[i] = 30
    }
    t.mock.timers.tick(90)
    await Promise.resolve()
    assert.equal(h.current, true)

    // Удерживает активность до истечения hangover 350 мс, затем сбрасывает
    testEnv.fillBins = () => {}
    t.mock.timers.tick(270)
    await Promise.resolve()
    assert.equal(h.current, true)

    t.mock.timers.tick(180)
    await Promise.resolve()
    assert.equal(h.current, false)

    h.unmount()
    assert.equal(testEnv.contexts[0].sources[0].disconnected, true)
  })

  it('keeps gesture listeners attached after failed resume and detaches only once running', async () => {
    setupEnv({ initialState: 'suspended' })
    const track = { kind: 'audio', readyState: 'live' }
    const h = harness.mount(() => useAudioActivity(track, true))

    assert.equal(testEnv.win.listenerCounts.get('click'), 1)
    assert.equal(testEnv.win.listenerCounts.get('keydown'), 1)

    // Первый жест (keydown) падает — слушатели должны остаться на месте
    testEnv.allowResume = false
    testEnv.win.dispatchEvent(new Event('keydown'))
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(testEnv.contexts[0].state, 'suspended')
    assert.equal(testEnv.win.listenerCounts.get('click'), 1)
    assert.equal(testEnv.win.listenerCounts.get('keydown'), 1)

    // Второй жест (click) успешен — контекст running, слушатели сняты
    testEnv.allowResume = true
    testEnv.win.dispatchEvent(new Event('click'))
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(testEnv.contexts[0].state, 'running')
    assert.equal(testEnv.win.listenerCounts.get('click'), 0)
    assert.equal(testEnv.win.listenerCounts.get('keydown'), 0)

    h.unmount()
  })
})
