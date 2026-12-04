import { describe, it, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'

class FakeAudioTrack extends EventTarget {
  constructor(id = 'raw-audio-1', kind = 'audio') {
    super()
    this.id = id
    this.kind = kind
    this.readyState = 'live'
    this.enabled = true
    this.stopped = false
    this.listenerCounts = new Map()
  }
  addEventListener(type, fn, opts) {
    this.listenerCounts.set(type, (this.listenerCounts.get(type) ?? 0) + 1)
    super.addEventListener(type, fn, opts)
  }
  removeEventListener(type, fn, opts) {
    this.listenerCounts.set(type, Math.max(0, (this.listenerCounts.get(type) ?? 0) - 1))
    super.removeEventListener(type, fn, opts)
  }
  stop() {
    this.stopped = true
    this.readyState = 'ended'
  }
}

class FakeNode {
  constructor(name) {
    this.name = name
    this.connections = []
    this.disconnectedFrom = []
    this.disconnectedAll = false
    this.gain = {
      value: 1,
      setValueAtTime: (v) => { this.gain.value = v },
    }
  }
  connect(dest) {
    this.connections.push(dest)
  }
  disconnect(dest) {
    if (dest === undefined) {
      this.disconnectedAll = true
      this.connections = []
    } else {
      this.disconnectedFrom.push(dest)
      this.connections = this.connections.filter((c) => c !== dest)
    }
  }
}

let testEnv = {}

mock.module('@workadventure/noise-suppression/deepfilternet', {
  exports: {
    DEEPFILTERNET_SAMPLE_RATE: 48000,
    createDeepFilterNetAudioWorklet: async (ctx, opts) => {
      return testEnv.onCreateWorklet(ctx, opts)
    },
  },
})

const df = await import('../src/audio/deepFilterNet.js')

function setupEnv() {
  const storage = new Map()
  const win = new EventTarget()
  win.AudioWorklet = function AudioWorklet() {}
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
    constructor(opts) {
      this.opts = opts
      this.state = 'running'
      this.currentTime = 0
      this.closed = false
      this.sourceNodes = []
      this.gainNodes = []
      this.destNodes = []
      testEnv.contexts.push(this)
    }
    resume() {
      this.state = 'running'
      return Promise.resolve()
    }
    close() {
      this.closed = true
      this.state = 'closed'
      return Promise.resolve()
    }
    createMediaStreamSource() {
      const n = new FakeNode('source')
      this.sourceNodes.push(n)
      return n
    }
    createMediaStreamDestination() {
      const n = new FakeNode('dest')
      const outTrack = new FakeAudioTrack(`proc-${testEnv.procSeq += 1}`)
      n.stream = { getAudioTracks: () => [outTrack] }
      this.destNodes.push(n)
      return n
    }
    createGain() {
      const n = new FakeNode(`gain-${this.gainNodes.length}`)
      this.gainNodes.push(n)
      return n
    }
  }

  win.AudioContext = FakeAudioContext
  globalThis.window = win
  globalThis.WebAssembly = { compile: () => {} }
  globalThis.MediaStream = class FakeMediaStream {
    constructor(tracks) { this.tracks = tracks }
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    configurable: true,
  })

  let workletSeq = 0
  testEnv = {
    win,
    storage,
    contexts: [],
    worklets: [],
    procSeq: 0,
    onCreateWorklet: async (_ctx, opts) => {
      const handle = {
        id: ++workletSeq,
        opts,
        node: new FakeNode(`worklet-${workletSeq}`),
        disposed: false,
        ready: Promise.resolve(),
        dispose() { this.disposed = true },
      }
      testEnv.worklets.push(handle)
      return handle
    },
  }
}

describe('deepFilterNet', () => {
  beforeEach(() => setupEnv())

  it('getSavedAttenuationDb preserves 0 dB and rejects null/empty/NaN (M6 #3)', () => {
    assert.equal(df.getSavedAttenuationDb(), df.DEFAULT_ATTENUATION_DB)
    testEnv.storage.set('pettyconf:attenuationDb', '0')
    assert.equal(df.getSavedAttenuationDb(), 0)
    testEnv.storage.set('pettyconf:attenuationDb', '')
    assert.equal(df.getSavedAttenuationDb(), df.DEFAULT_ATTENUATION_DB)
    testEnv.storage.set('pettyconf:attenuationDb', 'NaN')
    assert.equal(df.getSavedAttenuationDb(), df.DEFAULT_ATTENUATION_DB)
    testEnv.storage.set('pettyconf:attenuationDb', '40')
    assert.equal(df.getSavedAttenuationDb(), 40)
  })

  it('setLevel overrides initial options.speechAttenuationDb and preserves 0 dB (M6 #1)', async () => {
    const rawTrack = new FakeAudioTrack()
    const pipe = await df.createDeepFilterPipeline(rawTrack, {
      enabled: true,
      speechAttenuationDb: 25,
    })

    assert.equal(testEnv.worklets[0].opts.speechAttenuationDb, 25)
    assert.equal(testEnv.worklets[0].opts.pauseAttenuationDb, 45)

    await pipe.setLevel(40)
    assert.equal(testEnv.worklets[1].opts.speechAttenuationDb, 40)
    assert.equal(testEnv.worklets[1].opts.pauseAttenuationDb, 60)
    assert.equal(pipe.getLevel(), 40)
    assert.equal(testEnv.storage.get('pettyconf:attenuationDb'), '40')

    await pipe.setLevel(0)
    assert.equal(testEnv.worklets[2].opts.speechAttenuationDb, 0)
    assert.equal(testEnv.worklets[2].opts.pauseAttenuationDb, 20)
    assert.equal(pipe.getLevel(), 0)
    assert.equal(testEnv.storage.get('pettyconf:attenuationDb'), '0')

    pipe.cleanup()
  })

  it('discards out-of-order concurrent setLevel handles without leaking nodes (M6 #2)', async () => {
    const deferred = []
    let seq = 0
    testEnv.onCreateWorklet = (_ctx, opts) => {
      const id = ++seq
      if (id === 1) {
        const h = {
          id,
          opts,
          node: new FakeNode(`w-${id}`),
          disposed: false,
          ready: Promise.resolve(),
          dispose() { this.disposed = true },
        }
        testEnv.worklets.push(h)
        return Promise.resolve(h)
      }
      return new Promise((resolve) => {
        deferred.push({ id, opts, resolve })
      })
    }

    const rawTrack = new FakeAudioTrack()
    const pipe = await df.createDeepFilterPipeline(rawTrack, {
      enabled: true,
      speechAttenuationDb: 25,
    })
    const ctx = testEnv.contexts[0]
    const sourceNode = ctx.sourceNodes[0]
    const dryGain = ctx.gainNodes[0]
    const wetGain = ctx.gainNodes[1]
    const h0 = testEnv.worklets[0]

    const p15 = pipe.setLevel(15)
    const p40 = pipe.setLevel(40)
    await Promise.resolve()
    assert.equal(deferred.length, 2)
    // Во время ожидания смены уровня включён dry-bypass
    assert.equal(dryGain.gain.value, 1)
    assert.equal(wetGain.gain.value, 0)

    // Второй вызов (40) завершается раньше первого (15)
    const h40 = {
      id: 3,
      opts: deferred[1].opts,
      node: new FakeNode('w-3'),
      disposed: false,
      dispose() { this.disposed = true },
    }
    testEnv.worklets.push(h40)
    deferred[1].resolve(h40)
    await p40

    assert.equal(h0.disposed, true)
    assert.equal(h40.disposed, false)
    assert.ok(sourceNode.connections.includes(h40.node))
    assert.ok(h40.node.connections.includes(wetGain))
    assert.equal(dryGain.gain.value, 0)
    assert.equal(wetGain.gain.value, 1)

    // Поздний результат (15) должен быть немедленно очищен без замены h40
    const h15 = {
      id: 2,
      opts: deferred[0].opts,
      node: new FakeNode('w-2'),
      disposed: false,
      dispose() { this.disposed = true },
    }
    testEnv.worklets.push(h15)
    deferred[0].resolve(h15)
    await p15

    assert.equal(h15.disposed, true)
    assert.equal(h15.node.disconnectedAll, true)
    assert.equal(h40.disposed, false)
    assert.ok(sourceNode.connections.includes(h40.node))

    pipe.cleanup()
  })

  it('cleanup during pending setLevel disposes late worklet without throwing (M6 #2)', async () => {
    let resolvePending
    let count = 0
    testEnv.onCreateWorklet = (_ctx, opts) => {
      count += 1
      if (count === 1) {
        return Promise.resolve({
          id: 1,
          opts,
          node: new FakeNode('w-1'),
          disposed: false,
          ready: Promise.resolve(),
          dispose() { this.disposed = true },
        })
      }
      return new Promise((res) => { resolvePending = res })
    }

    const rawTrack = new FakeAudioTrack()
    const pipe = await df.createDeepFilterPipeline(rawTrack, { enabled: true })
    const p = pipe.setLevel(40)
    await Promise.resolve()

    pipe.cleanup()
    const lateHandle = {
      id: 2,
      node: new FakeNode('w-2'),
      disposed: false,
      dispose() { this.disposed = true },
    }
    resolvePending(lateHandle)
    await p

    assert.equal(testEnv.contexts[0].closed, true)
    assert.equal(lateHandle.disposed, true)
    assert.equal(lateHandle.node.disconnectedAll, true)
  })

  it('rawTrack ended triggers idempotent full cleanup and omits mute/unmute listeners (M6 #4)', async () => {
    const rawTrack = new FakeAudioTrack()
    const pipe = await df.createDeepFilterPipeline(rawTrack, { enabled: true })

    assert.equal(rawTrack.listenerCounts.get('mute') ?? 0, 0)
    assert.equal(rawTrack.listenerCounts.get('unmute') ?? 0, 0)
    assert.equal(rawTrack.listenerCounts.get('ended'), 1)

    rawTrack.dispatchEvent(new Event('ended'))

    assert.equal(pipe.track.stopped, true)
    assert.equal(testEnv.worklets[0].disposed, true)
    assert.equal(testEnv.contexts[0].closed, true)
    assert.equal(rawTrack.listenerCounts.get('ended'), 0)
    assert.equal(testEnv.win.listenerCounts.get('click') ?? 0, 0)
    assert.equal(testEnv.win.listenerCounts.get('keydown') ?? 0, 0)

    // Повторный cleanup безопасен (идемпотентен)
    pipe.cleanup()
  })

  it('keeps previous attenuation level on setLevel error so retry succeeds and catches ready rejections', async () => {
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)

    try {
      let attempt = 0
      let rejectInitialReady
      let rejectDiscardedReady
      testEnv.onCreateWorklet = async (_ctx, opts) => {
        attempt += 1
        if (attempt === 1) {
          const handle = {
            id: 1,
            opts,
            node: new FakeNode('w-1'),
            disposed: false,
            ready: new Promise((_, rej) => { rejectInitialReady = rej }),
            dispose() { this.disposed = true },
          }
          testEnv.worklets.push(handle)
          return handle
        }
        if (attempt === 2) {
          throw new Error('worklet load failed')
        }
        if (attempt === 3) {
          // Возвращаем ворклет с отложенным ready-rejection, чтобы проверить подавление при замене/ошибке
          return new Promise((resolve) => {
            const handle = {
              id: 3,
              opts,
              node: new FakeNode('w-3'),
              disposed: false,
              ready: new Promise((_, rej) => { rejectDiscardedReady = rej }),
              dispose() { this.disposed = true },
            }
            testEnv.worklets.push(handle)
            resolve(handle)
          })
        }
        const handle = {
          id: attempt,
          opts,
          node: new FakeNode(`w-${attempt}`),
          disposed: false,
          ready: Promise.resolve(),
          dispose() { this.disposed = true },
        }
        testEnv.worklets.push(handle)
        return handle
      }

      const rawTrack = new FakeAudioTrack()
      const pipe = await df.createDeepFilterPipeline(rawTrack, {
        enabled: true,
        speechAttenuationDb: 25,
      })

      // Ошибка смены уровня на 40 дБ не должна менять getLevel() или localStorage и блокировать повтор
      await pipe.setLevel(40)
      assert.equal(pipe.getLevel(), 25)
      assert.equal(testEnv.storage.get('pettyconf:attenuationDb'), undefined)
      assert.equal(testEnv.contexts[0].gainNodes[1].gain.value, 1)

      // Повторный вызов setLevel(40) выполняется и успешно меняет уровень
      await pipe.setLevel(40)
      assert.equal(pipe.getLevel(), 40)
      assert.equal(testEnv.storage.get('pettyconf:attenuationDb'), '40')

      // Гонка setLevel(15) -> setLevel(25) с отклонённым ready на отброшенном ворклете
      const p15 = pipe.setLevel(15)
      rejectDiscardedReady?.(new Error('Timed out waiting for worklet'))
      await p15
      rejectInitialReady?.(new Error('Timed out waiting for worklet'))
      await new Promise((r) => setTimeout(r, 0))

      assert.equal(unhandled.length, 0)
      pipe.cleanup()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
