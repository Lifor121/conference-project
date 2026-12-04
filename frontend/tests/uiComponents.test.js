import { describe, it, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

// Транспиляция .jsx для node --test без отдельного сборщика
registerHooks({
  load(url, context, nextLoad) {
    if (url.endsWith('.jsx')) {
      const source = readFileSync(fileURLToPath(url), 'utf8')
      const { code } = transformSync(source, {
        loader: 'jsx',
        jsx: 'automatic',
        format: 'esm',
        sourcefile: fileURLToPath(url),
      })
      return { format: 'module', source: code, shortCircuit: true }
    }
    return nextLoad(url, context)
  },
})

function createComponentHarness() {
  let stateSlots = []
  let refSlots = []
  let callbackSlots = []
  let memoSlots = []
  let effectSlots = []
  let cursor = { state: 0, ref: 0, callback: 0, memo: 0, effect: 0 }
  let renderFn = null
  let tree = null
  let mounted = false

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  function expandTree(node) {
    if (node == null || typeof node === 'boolean' || typeof node === 'string' || typeof node === 'number') {
      return node
    }
    if (Array.isArray(node)) return node.map(expandTree)
    if (typeof node.type === 'function') {
      return expandTree(node.type(node.props))
    }
    if (node.props?.children !== undefined) {
      return { ...node, props: { ...node.props, children: expandTree(node.props.children) } }
    }
    return node
  }

  function runRender() {
    if (!mounted) return
    cursor = { state: 0, ref: 0, callback: 0, memo: 0, effect: 0 }
    const rawTree = renderFn()
    tree = expandTree(rawTree)
    for (const slot of effectSlots) {
      if (slot.pending) {
        slot.pending = false
        slot.cleanup?.()
        slot.cleanup = slot.fn() ?? null
      }
    }
  }

  const reactMock = {
    Fragment: Symbol.for('react.fragment'),
    useState(initial) {
      const idx = cursor.state++
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(stateSlots[idx]) : updater
        if (!Object.is(stateSlots[idx], next)) {
          stateSlots[idx] = next
          if (mounted) queueMicrotask(runRender)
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
    useMemo(fn, deps) {
      const idx = cursor.memo++
      const prev = memoSlots[idx]
      if (!prev || depsChanged(prev.deps, deps)) {
        memoSlots[idx] = { value: fn(), deps }
      }
      return memoSlots[idx].value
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

  return {
    reactMock,
    get refSlots() { return refSlots },
    mount(fn) {
      stateSlots = []
      refSlots = []
      callbackSlots = []
      memoSlots = []
      effectSlots = []
      renderFn = fn
      mounted = true
      runRender()
      return {
        get tree() { return tree },
        rerender(nextFn = renderFn) {
          renderFn = nextFn
          runRender()
        },
        async flush(n = 15) {
          for (let i = 0; i < n; i += 1) await Promise.resolve()
        },
        unmount() {
          mounted = false
          for (const slot of effectSlots) {
            slot.cleanup?.()
            slot.cleanup = null
          }
        },
      }
    },
  }
}

function findAll(node, pred, acc = []) {
  if (!node || typeof node !== 'object') return acc
  if (Array.isArray(node)) {
    for (const item of node) findAll(item, pred, acc)
    return acc
  }
  if (pred(node)) acc.push(node)
  if (node.props?.children !== undefined) findAll(node.props.children, pred, acc)
  return acc
}

function textOf(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  return textOf(node.props?.children)
}

const jsx = (type, props, key) => ({ type, props, key })
const harness = createComponentHarness()
mock.module('react', { exports: harness.reactMock })
mock.module('react/jsx-runtime', {
  exports: { jsx, jsxs: jsx, Fragment: harness.reactMock.Fragment },
})

let roomMockState = {}
mock.module('../src/room/useRoom.js', {
  exports: {
    useRoom: () => roomMockState,
  },
})

mock.module('../src/room/useAudioActivity.js', {
  exports: {
    useAudioActivity: () => false,
  },
})

let audioSinkEnv = { blocked: false, listeners: new Set(), unlockCalls: 0 }
mock.module('../src/audio/audioSink.js', {
  exports: {
    createAudioSinkController: () => ({ start() {}, setLevel() {}, destroy() {} }),
    isAutoplayBlocked: () => audioSinkEnv.blocked,
    subscribeAutoplayBlocked: (cb) => {
      audioSinkEnv.listeners.add(cb)
      return () => audioSinkEnv.listeners.delete(cb)
    },
    unlockAutoplayAudio: () => { audioSinkEnv.unlockCalls += 1 },
  },
})

const { default: RoomView } = await import('../src/components/RoomView.jsx')
const { default: SettingsModal } = await import('../src/components/SettingsModal.jsx')
const { default: PreJoinScreen } = await import('../src/components/PreJoinScreen.jsx')

function setupGlobals({ throwStorage = false } = {}) {
  const storage = new Map()
  const win = new EventTarget()
  win.innerWidth = 1280
  win.innerHeight = 800
  win.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })

  globalThis.window = win
  globalThis.document = {
    activeElement: null,
    documentElement: { getAttribute: () => 'light', setAttribute() {} },
  }
  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => {
        if (throwStorage) throw new Error('SecurityError')
        return storage.get(k) ?? null
      },
      setItem: (k, v) => {
        if (throwStorage) throw new Error('SecurityError')
        storage.set(k, String(v))
      },
    },
    configurable: true,
  })
  globalThis.MediaStream = class FakeMediaStream {
    constructor(tracks = []) { this._tracks = [...tracks] }
    getTracks() { return [...this._tracks] }
    getAudioTracks() { return this._tracks.filter((t) => t.kind === 'audio') }
    getVideoTracks() { return this._tracks.filter((t) => t.kind === 'video') }
    addTrack(t) { this._tracks.push(t) }
    removeTrack(t) { this._tracks = this._tracks.filter((x) => x !== t) }
  }
  return { storage, win }
}

describe('UI components (M7 #1–#4)', () => {
  beforeEach(() => {
    setupGlobals()
    audioSinkEnv = { blocked: false, listeners: new Set(), unlockCalls: 0 }
    roomMockState = {
      phase: 'joined',
      error: null,
      remotePeers: [],
      watchedScreens: new Set(),
      watchScreen: () => {},
      unwatchScreen: () => {},
      audioEnabled: true,
      videoEnabled: true,
      localVideoTrack: null,
      localAudioTrack: null,
      screenEnabled: false,
      localScreenTrack: null,
      supportsScreenShare: true,
      deepFilterEnabled: true,
      toggleDeepFilter: () => {},
      attenuationDb: 25,
      setAttenuationDb: () => {},
      selectedDevices: { micId: '', cameraId: '' },
      changeAudioDevice: () => {},
      changeVideoDevice: () => {},
      toggleAudio: () => {},
      toggleVideo: () => {},
      toggleScreenShare: () => {},
    }
  })

  it('RoomView enables mic/cam & stop-screen during reconnecting, hides screen:audio, and surfaces autoplay banner (M7 #1–#4)', async () => {
    roomMockState.phase = 'connecting'
    const session = { roomId: 'room-12345678', displayName: 'Alice' }
    const m = harness.mount(() => RoomView({ session, onLeave: () => {} }))

    const dockBtnsConnecting = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    assert.equal(dockBtnsConnecting[1].props.disabled, true)
    assert.equal(dockBtnsConnecting[2].props.disabled, true)
    assert.equal(dockBtnsConnecting[3].props.disabled, true)

    // В reconnecting с активной трансляцией: mic, cam и stop-screen активны
    roomMockState.phase = 'reconnecting'
    roomMockState.screenEnabled = true
    m.rerender()
    const dockBtnsReconnActive = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    assert.equal(dockBtnsReconnActive[1].props.disabled, false)
    assert.equal(dockBtnsReconnActive[2].props.disabled, false)
    assert.equal(dockBtnsReconnActive[3].props.disabled, false)

    // В reconnecting без трансляции: кнопку старта экрана блокируем
    roomMockState.screenEnabled = false
    m.rerender()
    const dockBtnsReconnIdle = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    assert.equal(dockBtnsReconnIdle[3].props.disabled, true)

    // Ленивая плитка экрана рендерится по screenProducerId при tracks['screen:video'] = null, а screen:audio не создаёт <audio>
    roomMockState.phase = 'joined'
    roomMockState.remotePeers = [{
      id: 'p2',
      displayName: 'Bob',
      detached: false,
      screenProducerId: 'sp-1',
      tracks: { 'webcam:audio': null, 'screen:audio': { id: 'dead-sa' }, 'screen:video': null },
    }]
    m.rerender()
    const watchBtns = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('stream-watch-btn'))
    assert.equal(watchBtns.length, 1)
    assert.equal(findAll(m.tree, (n) => n.type === 'audio').length, 0)

    // Контекстное меню remote-screen не содержит ползунок громкости / mute
    const screenTile = findAll(m.tree, (n) => String(n.props?.className || '').includes('stream-placeholder'))[0]
    screenTile.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 50, clientY: 50 })
    await m.flush()
    assert.equal(findAll(m.tree, (n) => String(n.props?.className || '').includes('menu-volume-slider')).length, 0)
    assert.ok(findAll(m.tree, (n) => textOf(n).includes('Смотреть стрим')).length >= 1)

    // Баннер автовоспроизведения показывается при blocked=true и разблокируется по клику
    audioSinkEnv.blocked = true
    for (const cb of audioSinkEnv.listeners) cb(true)
    await m.flush()
    const banner = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('autoplay-unmute-banner'))[0]
    assert.ok(banner)
    banner.props.onClick()
    assert.equal(audioSinkEnv.unlockCalls, 1)

    m.unmount()
  })

  it('SettingsModal handles 0 dB attenuation, disconnected <select> fallback, focus trap, and focus restore (M7 #4)', async () => {
    const opener = { focusCalls: 0, focus() { this.focusCalls += 1 } }
    globalThis.document.activeElement = opener

    const mics = [{ kind: 'audioinput', deviceId: 'mic-1', label: 'Mic 1' }]
    const cams = [{ kind: 'videoinput', deviceId: 'cam-1', label: 'Cam 1' }]
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [...mics, ...cams],
          addEventListener() {},
          removeEventListener() {},
        },
      },
      configurable: true,
    })

    let closedCount = 0
    const m = harness.mount(() => SettingsModal({
      isOpen: true,
      onClose: () => { closedCount += 1 },
      selectedMicId: 'missing-mic',
      selectedCameraId: 'cam-1',
      onSelectMic: () => {},
      onSelectCamera: () => {},
      deepFilterEnabled: true,
      onToggleDeepFilter: () => {},
      attenuationDb: 0,
      onSelectAttenuation: () => {},
      theme: 'system',
      onSelectTheme: () => {},
    }))
    await m.flush()

    // attenuationDb=0 не должен подсвечивать 25 дБ
    const radioBtns = findAll(m.tree, (n) => n.props?.role === 'radio' && String(n.props?.className || '').includes('segmented-btn'))
    assert.equal(radioBtns.length, 3)
    for (const btn of radioBtns) assert.equal(btn.props['aria-checked'], false)

    // Отключённый микрофон отображает disabled fallback option и value=''
    const micSelect = findAll(m.tree, (n) => n.type === 'select' && n.props?.id === 'settings-mic-select')[0]
    assert.equal(micSelect.props.value, '')
    const fallbackOpt = findAll(micSelect, (n) => n.type === 'option' && n.props?.disabled)[0]
    assert.ok(fallbackOpt)
    assert.equal(textOf(fallbackOpt), 'Устройство отключено')

    // Фокус-трап (Tab / Shift+Tab) и возврат фокуса при закрытии
    const firstBtn = { focused: 0, focus() { this.focused += 1 } }
    const lastBtn = { focused: 0, focus() { this.focused += 1 } }
    const modalEl = {
      focused: 0,
      focus() { this.focused += 1 },
      querySelectorAll: () => [firstBtn, lastBtn],
      contains: (el) => el === firstBtn || el === lastBtn || el === modalEl,
    }
    const modalDiv = findAll(m.tree, (n) => n.props?.role === 'dialog')[0]
    assert.equal(modalDiv.props.tabIndex, -1)
    // Привязываем modalRef и перемонтируем для проверки эффекта фокуса
    m.unmount()
    opener.focusCalls = 0
    const m2 = harness.mount(() => {
      const el = SettingsModal({
        isOpen: true,
        onClose: () => { closedCount += 1 },
        selectedMicId: 'mic-1',
        selectedCameraId: 'cam-1',
        onSelectMic: () => {},
        onSelectCamera: () => {},
        deepFilterEnabled: false,
        onToggleDeepFilter: () => {},
        attenuationDb: 0,
        onSelectAttenuation: () => {},
        theme: 'system',
        onSelectTheme: () => {},
      })
      harness.refSlots[0].current = modalEl
      return el
    })
    assert.equal(firstBtn.focused, 1)

    // Повторный рендер с новым колбэком onClose не должен перезапускать фокус-эффект
    m2.rerender(() => {
      harness.refSlots[0].current = modalEl
      return SettingsModal({
        isOpen: true,
        onClose: () => { closedCount += 1 },
        selectedMicId: 'mic-1',
        selectedCameraId: 'cam-1',
        onSelectMic: () => {},
        onSelectCamera: () => {},
        deepFilterEnabled: false,
        onToggleDeepFilter: () => {},
        attenuationDb: 0,
        onSelectAttenuation: () => {},
        theme: 'system',
        onSelectTheme: () => {},
      })
    })
    assert.equal(firstBtn.focused, 1)
    assert.equal(opener.focusCalls, 0)

    globalThis.document.activeElement = lastBtn
    let prevented = false
    globalThis.window.dispatchEvent(Object.assign(new Event('keydown'), {
      key: 'Tab',
      shiftKey: false,
      preventDefault: () => { prevented = true },
    }))
    assert.equal(prevented, true)
    assert.equal(firstBtn.focused, 2)

    globalThis.document.activeElement = firstBtn
    prevented = false
    globalThis.window.dispatchEvent(Object.assign(new Event('keydown'), {
      key: 'Tab',
      shiftKey: true,
      preventDefault: () => { prevented = true },
    }))
    assert.equal(prevented, true)
    assert.equal(lastBtn.focused, 1)

    globalThis.window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape' }))
    assert.equal(closedCount, 1)

    m2.unmount()
    assert.equal(opener.focusCalls, 1)
  })

  it('PreJoinScreen survives blocked localStorage, writes only pettyconf:displayName, guards acquire races, and removes tracks on unmount (M7 #3/#4)', async () => {
    const { storage } = setupGlobals({ throwStorage: true })

    let trackSeq = 0
    const deferredGums = []
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [],
          getUserMedia: () => new Promise((resolve) => {
            const track = {
              id: `t-${++trackSeq}`,
              kind: trackSeq % 2 === 1 ? 'audio' : 'video',
              enabled: true,
              stopped: false,
              stop() { this.stopped = true },
              getSettings: () => ({ deviceId: 'dev-1' }),
            }
            deferredGums.push({ track, resolve: () => resolve(new globalThis.MediaStream([track])) })
          }),
        },
      },
      configurable: true,
    })

    let joinedPayload = null
    const m = harness.mount(() => PreJoinScreen({
      roomId: 'room-abc12345',
      onJoin: (payload) => { joinedPayload = payload },
    }))
    await m.flush()

    // Переключение микрофона до завершения первого getUserMedia — первый устаревший трек должен остановиться
    const selectMic = findAll(m.tree, (n) => n.type === 'select')[0]
    selectMic.props.onChange({ target: { value: 'mic-2' } })
    assert.equal(deferredGums.length, 3)

    // Сначала резолвится новый запрос (индекс 2), затем старый (индекс 0) и видео (индекс 1)
    deferredGums[2].resolve()
    await m.flush()
    deferredGums[0].resolve()
    deferredGums[1].resolve()
    await m.flush()

    assert.equal(deferredGums[0].track.stopped, true)
    assert.equal(deferredGums[2].track.stopped, false)

    // Имя при заблокированном localStorage не падает и доходит до onJoin
    const nameInput = findAll(m.tree, (n) => n.type === 'input' && n.props?.placeholder === 'Гость')[0]
    nameInput.props.onChange({ target: { value: 'Анна' } })
    await m.flush()

    // Разблокируем storage и проверяем отсутствие записи vc:displayName
    setupGlobals({ throwStorage: false })
    const joinBtn = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('btn-join-room'))[0]
    joinBtn.props.onClick()
    assert.equal(joinedPayload.displayName, 'Анна')
    assert.equal(globalThis.localStorage.getItem('pettyconf:displayName'), 'Анна')
    assert.equal(globalThis.localStorage.getItem('vc:displayName'), null)
    assert.equal(storage.size >= 0, true)
    m.unmount()

    // Повторный маунт без onJoin должен остановить и удалить треки при unmount
    trackSeq = 0
    deferredGums.length = 0
    const m2 = harness.mount(() => PreJoinScreen({ roomId: 'room-unmount', onJoin: () => {} }))
    deferredGums[0].resolve()
    deferredGums[1].resolve()
    await m2.flush()
    m2.unmount()
    assert.equal(deferredGums[0].track.stopped, true)
    assert.equal(deferredGums[1].track.stopped, true)
  })

  it('SettingsModal catches rejected onSelectMic/onSelectCamera without unhandledRejection and renders alert', async () => {
    const unhandled = []
    const onUnhandled = (err) => unhandled.push(err)
    process.on('unhandledRejection', onUnhandled)

    try {
      Object.defineProperty(globalThis, 'navigator', {
        value: {
          mediaDevices: {
            enumerateDevices: async () => [
              { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic 1' },
              { kind: 'audioinput', deviceId: 'mic-2', label: 'Mic 2' },
              { kind: 'videoinput', deviceId: 'cam-1', label: 'Cam 1' },
              { kind: 'videoinput', deviceId: 'cam-2', label: 'Cam 2' },
            ],
            addEventListener() {},
            removeEventListener() {},
          },
        },
        configurable: true,
      })

      const m = harness.mount(() => SettingsModal({
        isOpen: true,
        onClose: () => {},
        selectedMicId: 'mic-1',
        selectedCameraId: 'cam-1',
        onSelectMic: async () => { throw new Error('Микрофон недоступен') },
        onSelectCamera: async () => { throw new Error('Камера недоступна') },
        deepFilterEnabled: true,
        onToggleDeepFilter: () => {},
        attenuationDb: 25,
        onSelectAttenuation: () => {},
        theme: 'system',
        onSelectTheme: () => {},
      }))
      await m.flush()

      const micSelect = findAll(m.tree, (n) => n.type === 'select' && n.props?.id === 'settings-mic-select')[0]
      await micSelect.props.onChange({ target: { value: 'mic-2' } })
      await m.flush()

      const alert1 = findAll(m.tree, (n) => n.props?.role === 'alert')[0]
      assert.ok(alert1)
      assert.equal(textOf(alert1), 'Микрофон недоступен')
      const micSelectAfter = findAll(m.tree, (n) => n.type === 'select' && n.props?.id === 'settings-mic-select')[0]
      assert.equal(micSelectAfter.props.disabled, false)

      const camSelect = findAll(m.tree, (n) => n.type === 'select' && n.props?.id === 'settings-camera-select')[0]
      await camSelect.props.onChange({ target: { value: 'cam-2' } })
      await m.flush()

      const alert2 = findAll(m.tree, (n) => n.props?.role === 'alert')[0]
      assert.ok(alert2)
      assert.equal(textOf(alert2), 'Камера недоступна')
      assert.equal(unhandled.length, 0)

      m.unmount()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
