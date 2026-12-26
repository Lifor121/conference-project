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
const { useLightboxZoom } = await import('../src/hooks/useLightboxZoom.js')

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
      detachMediaForPreJoin: () => ({
        audioTrack: null,
        videoTrack: null,
        audioEnabled: false,
        videoEnabled: false,
        deepFilterEnabled: true,
        devices: { micId: '', cameraId: '' },
      }),
    }
  })

  it('RoomView enables mic/cam & stop-screen during reconnecting only while active, hides screen:audio, passes detachMediaForPreJoin on leave, and surfaces autoplay banner (M7 #1–#4)', async () => {
    roomMockState.phase = 'connecting'
    const session = { roomId: 'room-12345678', displayName: 'Alice' }
    let leavePayload = null
    const handoffObj = {
      audioTrack: { id: 'a-keep', kind: 'audio', readyState: 'live' },
      videoTrack: null,
      audioEnabled: true,
      videoEnabled: false,
      deepFilterEnabled: true,
      devices: { micId: 'mic-1', cameraId: '' },
    }
    roomMockState.detachMediaForPreJoin = () => handoffObj
    const m = harness.mount(() => RoomView({ session, onLeave: (payload) => { leavePayload = payload } }))

    const dockBtnsConnecting = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    assert.equal(dockBtnsConnecting[1].props.disabled, true)
    assert.equal(dockBtnsConnecting[2].props.disabled, true)
    assert.equal(dockBtnsConnecting[3].props.disabled, true)

    // В reconnecting с активными микрофоном, камерой и трансляцией: все три можно выключить
    roomMockState.phase = 'reconnecting'
    roomMockState.screenEnabled = true
    m.rerender()
    const dockBtnsReconnActive = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    assert.equal(dockBtnsReconnActive[1].props.disabled, false)
    assert.equal(dockBtnsReconnActive[2].props.disabled, false)
    assert.equal(dockBtnsReconnActive[3].props.disabled, false)

    // В reconnecting с выключенными микрофоном, камерой и экраном: включение блокируем
    roomMockState.audioEnabled = false
    roomMockState.videoEnabled = false
    roomMockState.screenEnabled = false
    m.rerender()
    const dockBtnsReconnIdle = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    assert.equal(dockBtnsReconnIdle[1].props.disabled, true)
    assert.equal(dockBtnsReconnIdle[2].props.disabled, true)
    assert.equal(dockBtnsReconnIdle[3].props.disabled, true)

    dockBtnsReconnIdle[4].props.onClick()
    assert.equal(leavePayload, handoffObj)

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
    const makeTrack = (kind) => ({
      id: `t-${++trackSeq}`,
      kind,
      enabled: true,
      readyState: 'live',
      stopped: false,
      stop() { this.stopped = true; this.readyState = 'ended' },
      getSettings: () => ({ deviceId: kind === 'audio' ? 'mic-1' : 'cam-1' }),
    })
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [
            { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic 1' },
            { kind: 'audioinput', deviceId: 'mic-2', label: 'Mic 2' },
            { kind: 'videoinput', deviceId: 'cam-1', label: 'Cam 1' },
          ],
          getUserMedia: (constraints) => new Promise((resolve) => {
            const tracks = []
            if (constraints?.audio) tracks.push(makeTrack('audio'))
            if (constraints?.video) tracks.push(makeTrack('video'))
            deferredGums.push({
              constraints,
              tracks,
              resolve: () => resolve(new globalThis.MediaStream(tracks)),
            })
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

    // Первый вход делает один комбинированный запрос getUserMedia({ audio, video })
    assert.equal(deferredGums.length, 1)
    assert.ok(deferredGums[0].constraints.audio)
    assert.ok(deferredGums[0].constraints.video)

    // Переключение микрофона до завершения первого getUserMedia — устаревший аудио-трек остановится, видео сохранится
    const selectMic = findAll(m.tree, (n) => n.type === 'select')[0]
    selectMic.props.onChange({ target: { value: 'mic-2' } })
    assert.equal(deferredGums.length, 2)

    // Сначала резолвится новый запрос микрофона (индекс 1), затем исходный комбинированный (индекс 0)
    deferredGums[1].resolve()
    await m.flush()
    deferredGums[0].resolve()
    await m.flush()

    assert.equal(deferredGums[0].tracks[0].stopped, true)
    assert.equal(deferredGums[0].tracks[1].stopped, false)
    assert.equal(deferredGums[1].tracks[0].stopped, false)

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
    await m2.flush()
    deferredGums[0].resolve()
    await m2.flush()
    m2.unmount()
    assert.equal(deferredGums[0].tracks[0].stopped, true)
    assert.equal(deferredGums[0].tracks[1].stopped, true)
  })

  it('PreJoinScreen combines initial permission prompt, handles NotAllowedError without double prompt, and falls back on NotFoundError', async () => {
    const gumCalls = []
    let mode = 'not-allowed'
    const makeTrack = (kind) => ({
      id: `${kind}-fb`,
      kind,
      enabled: true,
      readyState: 'live',
      stopped: false,
      stop() { this.stopped = true; this.readyState = 'ended' },
      getSettings: () => ({ deviceId: `${kind}-1` }),
    })

    Object.defineProperty(globalThis, 'navigator', {
      value: {
        permissions: { query: async () => ({ state: 'prompt' }) },
        mediaDevices: {
          enumerateDevices: async () => [],
          getUserMedia: async (constraints) => {
            gumCalls.push(constraints)
            if (mode === 'not-allowed') {
              throw Object.assign(new Error('Permission denied'), { name: 'NotAllowedError' })
            }
            if (constraints.audio && constraints.video) {
              throw Object.assign(new Error('No camera'), { name: 'NotFoundError' })
            }
            if (constraints.video) {
              throw Object.assign(new Error('No camera'), { name: 'NotFoundError' })
            }
            return new globalThis.MediaStream([makeTrack('audio')])
          },
        },
      },
      configurable: true,
    })

    const m1 = harness.mount(() => PreJoinScreen({ roomId: 'room-denied', onJoin: () => {} }))
    await m1.flush()
    // NotAllowedError на комбинированном запросе не должен вызывать повторные getUserMedia
    assert.equal(gumCalls.length, 1)
    assert.ok(findAll(m1.tree, (n) => textOf(n).includes('Доступ к микрофону запрещён')).length >= 1)
    assert.ok(findAll(m1.tree, (n) => textOf(n).includes('Доступ к камере запрещён')).length >= 1)
    m1.unmount()

    // NotFoundError на комбинированном запросе делает fallback на раздельные запросы и сохраняет рабочий микрофон
    gumCalls.length = 0
    mode = 'no-camera'
    let joined = null
    const m2 = harness.mount(() => PreJoinScreen({ roomId: 'room-fallback', onJoin: (p) => { joined = p } }))
    await m2.flush()
    assert.equal(gumCalls.length, 3)
    findAll(m2.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('btn-join-room'))[0].props.onClick()
    assert.equal(joined.audioEnabled, true)
    assert.equal(joined.videoEnabled, false)
    m2.unmount()
  })

  it('PreJoinScreen stops hardware tracks on toggle OFF and re-acquires with ideal deviceId on toggle ON', async () => {
    const gumCalls = []
    const tracks = []
    let seq = 0
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [
            { kind: 'audioinput', deviceId: 'mic-a', label: 'Mic A' },
            { kind: 'audioinput', deviceId: 'mic-b', label: 'Mic B' },
            { kind: 'videoinput', deviceId: 'cam-a', label: 'Cam A' },
            { kind: 'videoinput', deviceId: 'cam-b', label: 'Cam B' },
          ],
          getUserMedia: async (constraints) => {
            gumCalls.push(constraints)
            const list = []
            if (constraints.audio) {
              const id = constraints.audio.deviceId?.exact || constraints.audio.deviceId?.ideal || 'mic-a'
              const t = {
                id: `a-${++seq}`,
                kind: 'audio',
                enabled: true,
                readyState: 'live',
                stopped: false,
                stop() { this.stopped = true; this.readyState = 'ended' },
                getSettings: () => ({ deviceId: id }),
              }
              tracks.push(t)
              list.push(t)
            }
            if (constraints.video) {
              const id = constraints.video.deviceId?.exact || constraints.video.deviceId?.ideal || 'cam-a'
              const t = {
                id: `v-${++seq}`,
                kind: 'video',
                enabled: true,
                readyState: 'live',
                stopped: false,
                stop() { this.stopped = true; this.readyState = 'ended' },
                getSettings: () => ({ deviceId: id }),
              }
              tracks.push(t)
              list.push(t)
            }
            return new globalThis.MediaStream(list)
          },
        },
      },
      configurable: true,
    })

    let joined = null
    const m = harness.mount(() => PreJoinScreen({ roomId: 'room-toggle', onJoin: (p) => { joined = p } }))
    await m.flush()

    const [initialAudio, initialVideo] = tracks
    assert.equal(gumCalls.length, 1)

    // Выключаем микрофон и камеру — оба трека должны физически остановиться
    const quickBtns = () => findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('quick-ctl-btn'))
    quickBtns()[0].props.onClick()
    quickBtns()[1].props.onClick()
    await m.flush()

    assert.equal(initialAudio.stopped, true)
    assert.equal(initialVideo.stopped, true)
    assert.equal(gumCalls.length, 1)

    // Смена устройства при выключенной камере не должна запускать getUserMedia
    const camSelect = findAll(m.tree, (n) => n.type === 'select')[1]
    camSelect.props.onChange({ target: { value: 'cam-b' } })
    await m.flush()
    assert.equal(gumCalls.length, 1)

    // Повторное включение камеры запрашивает только video с ideal deviceId
    quickBtns()[1].props.onClick()
    await m.flush()
    assert.equal(gumCalls.length, 2)
    assert.deepEqual(gumCalls[1], { video: { deviceId: { ideal: 'cam-b' } } })

    // Вход с выключенным микрофоном и включённой камерой
    findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('btn-join-room'))[0].props.onClick()
    assert.equal(joined.audioEnabled, false)
    assert.equal(joined.videoEnabled, true)
    assert.equal(joined.stream.getAudioTracks().length, 0)
    assert.equal(joined.stream.getVideoTracks().length, 1)
    assert.equal(joined.devices.cameraId, 'cam-b')
    m.unmount()
  })

  it('PreJoinScreen reuses initialMedia when returning from room without calling getUserMedia', async () => {
    const gumCalls = []
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [
            { kind: 'audioinput', deviceId: 'mic-1', label: 'Mic 1' },
            { kind: 'videoinput', deviceId: 'cam-1', label: 'Cam 1' },
          ],
          getUserMedia: async (c) => {
            gumCalls.push(c)
            return new globalThis.MediaStream()
          },
        },
      },
      configurable: true,
    })

    const keptAudio = {
      id: 'kept-a',
      kind: 'audio',
      enabled: true,
      readyState: 'live',
      stopped: false,
      stop() { this.stopped = true; this.readyState = 'ended' },
      getSettings: () => ({ deviceId: 'mic-1' }),
    }
    let joined = null
    const m = harness.mount(() => PreJoinScreen({
      roomId: 'room-return',
      initialMedia: {
        audioTrack: keptAudio,
        videoTrack: null,
        audioEnabled: true,
        videoEnabled: false,
        deepFilterEnabled: false,
        devices: { micId: 'mic-1', cameraId: 'cam-1' },
      },
      onJoin: (p) => { joined = p },
    }))
    await m.flush()

    assert.equal(gumCalls.length, 0)
    findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('btn-join-room'))[0].props.onClick()
    assert.equal(joined.audioEnabled, true)
    assert.equal(joined.videoEnabled, false)
    assert.deepEqual(joined.stream.getAudioTracks(), [keptAudio])
    assert.equal(joined.deepFilterEnabled, false)
    assert.deepEqual(joined.devices, { micId: 'mic-1', cameraId: 'cam-1' })
    m.unmount()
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

  it('persists mic, camera, and chatOpen preferences in localStorage across PreJoinScreen and RoomView', async () => {
    const { storage } = setupGlobals()
    storage.set('pettyconf:micEnabled', 'false')
    storage.set('pettyconf:cameraEnabled', 'false')
    storage.set('pettyconf:chatOpen', 'true')

    const gumCalls = []
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [],
          getUserMedia: async (c) => {
            gumCalls.push(c)
            return new globalThis.MediaStream()
          },
        },
      },
      configurable: true,
    })

    const mPre = harness.mount(() => PreJoinScreen({ roomId: 'room-prefs', onJoin: () => {} }))
    await mPre.flush()
    assert.equal(gumCalls.length, 0)
    const quickBtns = findAll(mPre.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('quick-ctl-btn'))
    assert.ok(String(quickBtns[0].props.className).includes('muted'))
    assert.ok(String(quickBtns[1].props.className).includes('muted'))
    quickBtns[0].props.onClick()
    await mPre.flush()
    assert.equal(storage.get('pettyconf:micEnabled'), 'true')
    mPre.unmount()

    let syncedChatOpen = null
    let readCount = 0
    roomMockState.setChatOpen = (v) => { syncedChatOpen = v }
    roomMockState.markChatRead = () => { readCount += 1 }
    const mRoom = harness.mount(() => RoomView({
      session: { roomId: 'room-prefs', displayName: 'Алиса' },
      onLeave: () => {},
    }))
    await mRoom.flush()
    assert.equal(syncedChatOpen, true)
    assert.ok(readCount >= 1)
    assert.equal(findAll(mRoom.tree, (n) => n.type === 'aside' && String(n.props?.className || '').includes('chat-drawer')).length, 1)

    const dockBtns = findAll(mRoom.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    dockBtns[1].props.onClick()
    dockBtns[2].props.onClick()
    dockBtns[5].props.onClick()
    await mRoom.flush()
    assert.equal(storage.get('pettyconf:micEnabled'), 'false')
    assert.equal(storage.get('pettyconf:cameraEnabled'), 'false')
    assert.equal(storage.get('pettyconf:chatOpen'), 'false')
    mRoom.unmount()
  })

  it('PreJoinScreen renders На главную button and calls onGoHome', async () => {
    let goHomeCalls = 0
    const storage = new Map([
      ['pettyconf:micEnabled', 'false'],
      ['pettyconf:cameraEnabled', 'false'],
    ])
    Object.defineProperty(globalThis, 'localStorage', {
      value: {
        getItem: (k) => storage.get(k) ?? null,
        setItem: (k, v) => storage.set(k, String(v)),
      },
      configurable: true,
    })
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        mediaDevices: {
          enumerateDevices: async () => [],
        },
      },
      configurable: true,
    })

    const m = harness.mount(() => PreJoinScreen({
      roomId: 'room-home',
      onJoin: () => {},
      onGoHome: () => { goHomeCalls += 1 },
    }))
    await m.flush()

    const homeBtn = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('prejoin-home-btn'))[0]
    assert.ok(homeBtn)
    assert.ok(textOf(homeBtn).includes('На главную'))
    homeBtn.props.onClick()
    assert.equal(goHomeCalls, 1)
    m.unmount()
  })

  it('RoomView opens tile fullscreen lightbox only from context menu, zooms video, auto-watches screen share, and closes on Escape and button', async () => {
    const watched = []
    roomMockState.watchScreen = (id) => { watched.push(id) }
    roomMockState.localVideoTrack = { id: 'lv-1', kind: 'video', readyState: 'live' }
    roomMockState.remotePeers = [{
      id: 'p2',
      displayName: 'Bob',
      detached: false,
      screenProducerId: 'sp-9',
      tracks: { 'webcam:audio': null, 'webcam:video': null, 'screen:video': null },
    }]

    const m = harness.mount(() => RoomView({
      session: { roomId: 'room-fs', displayName: 'Алиса' },
      onLeave: () => {},
    }))
    await m.flush()

    // На плитках нет оверлейных кнопок fullscreen и «Прекратить просмотр»
    assert.equal(findAll(m.tree, (n) => String(n.props?.className || '').includes('tile-fullscreen-btn')).length, 0)
    assert.equal(findAll(m.tree, (n) => String(n.props?.className || '').includes('stream-stop-watch-btn')).length, 0)

    // Открытие fullscreen на локальной плитке через ПКМ -> «На весь экран»
    const localTile = findAll(m.tree, (n) => String(n.props?.className || '').includes('is-local'))[0]
    localTile.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 40 })
    await m.flush()
    const menuFsBtn = findAll(m.tree, (n) => n.type === 'button' && textOf(n).includes('На весь экран'))[0]
    assert.ok(menuFsBtn)
    menuFsBtn.props.onClick()
    await m.flush()

    let dialog = findAll(m.tree, (n) => n.props?.role === 'dialog' && String(n.props?.className || '').includes('tile-lightbox'))[0]
    assert.ok(dialog)
    assert.ok(textOf(dialog).includes('Алиса (Вы)'))

    // Проверка зума: + -> 150%, - -> 100%
    const zoomInBtn = findAll(dialog, (n) => n.type === 'button' && n.props?.['aria-label'] === 'Увеличить')[0]
    const zoomOutBtn = findAll(dialog, (n) => n.type === 'button' && n.props?.['aria-label'] === 'Уменьшить')[0]
    assert.ok(zoomInBtn && zoomOutBtn)
    zoomInBtn.props.onClick()
    await m.flush()
    dialog = findAll(m.tree, (n) => n.props?.role === 'dialog' && String(n.props?.className || '').includes('tile-lightbox'))[0]
    assert.ok(textOf(dialog).includes('150%'))
    const zoomOutAfter = findAll(dialog, (n) => n.type === 'button' && n.props?.['aria-label'] === 'Уменьшить')[0]
    zoomOutAfter.props.onClick()
    await m.flush()
    dialog = findAll(m.tree, (n) => n.props?.role === 'dialog' && String(n.props?.className || '').includes('tile-lightbox'))[0]
    assert.ok(textOf(dialog).includes('100%'))

    // Закрытие по Escape
    globalThis.window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', preventDefault() {} }))
    await m.flush()
    assert.equal(findAll(m.tree, (n) => String(n.props?.className || '').includes('tile-lightbox')).length, 0)

    // Открытие fullscreen на неподключённой трансляции через ПКМ вызывает watchScreen
    const screenTile = findAll(m.tree, (n) => String(n.props?.className || '').includes('stream-placeholder'))[0]
    screenTile.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 40 })
    await m.flush()
    const menuFsScreen = findAll(m.tree, (n) => n.type === 'button' && textOf(n).includes('На весь экран'))[0]
    menuFsScreen.props.onClick()
    await m.flush()
    assert.deepEqual(watched, ['p2'])
    dialog = findAll(m.tree, (n) => n.props?.role === 'dialog' && String(n.props?.className || '').includes('tile-lightbox'))[0]
    assert.ok(dialog)

    const closeBtn = findAll(dialog, (n) => n.type === 'button' && n.props?.['aria-label'] === 'Закрыть просмотр')[0]
    assert.ok(closeBtn)
    closeBtn.props.onClick()
    await m.flush()
    assert.equal(findAll(m.tree, (n) => String(n.props?.className || '').includes('tile-lightbox')).length, 0)

    m.unmount()
  })

  it('RoomView handles popstate back navigation in logical order before leaving room', async () => {
    const stack = [{ page: 'home' }, { page: 'prejoin' }]
    let idx = 1
    let pushCount = 0
    let backCount = 0
    const mockHistory = {
      get state() { return stack[idx] },
      pushState(state) {
        pushCount += 1
        stack.splice(idx + 1)
        stack.push(state)
        idx = stack.length - 1
      },
      back() {
        backCount += 1
        if (idx > 0) idx -= 1
      },
    }
    globalThis.window.history = mockHistory

    let leaveCalls = 0
    const m = harness.mount(() => RoomView({
      session: { roomId: 'room-back', displayName: 'Алиса' },
      onLeave: () => { leaveCalls += 1 },
    }))
    await m.flush()
    assert.equal(pushCount, 1)

    // Открываем чат, настройки и полноэкранный просмотр плитки через ПКМ-меню
    const dockBtns = findAll(m.tree, (n) => n.type === 'button' && String(n.props?.className || '').includes('dock-btn'))
    dockBtns[0].props.onClick() // settings
    dockBtns[5].props.onClick() // chat
    const localTile = findAll(m.tree, (n) => String(n.props?.className || '').includes('is-local'))[0]
    localTile.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 40, clientY: 40 })
    await m.flush()
    const menuFsBtn = findAll(m.tree, (n) => n.type === 'button' && textOf(n).includes('На весь экран'))[0]
    menuFsBtn.props.onClick()
    await m.flush()

    const fireBack = async () => {
      idx -= 1
      globalThis.window.dispatchEvent(new Event('popstate'))
      await m.flush()
    }

    // 1. закрывается fullscreen tile
    await fireBack()
    assert.equal(findAll(m.tree, (n) => String(n.props?.className || '').includes('tile-lightbox')).length, 0)
    assert.equal(findAll(m.tree, (n) => n.props?.role === 'dialog' && String(n.props?.className || '').includes('settings-modal')).length, 1)
    assert.equal(findAll(m.tree, (n) => n.type === 'aside' && String(n.props?.className || '').includes('chat-drawer')).length, 1)
    assert.equal(leaveCalls, 0)

    // 2. закрываются настройки
    await fireBack()
    assert.equal(findAll(m.tree, (n) => n.props?.role === 'dialog' && String(n.props?.className || '').includes('settings-modal')).length, 0)
    assert.equal(findAll(m.tree, (n) => n.type === 'aside' && String(n.props?.className || '').includes('chat-drawer')).length, 1)
    assert.equal(leaveCalls, 0)

    // 3. закрывается чат
    await fireBack()
    assert.equal(findAll(m.tree, (n) => n.type === 'aside' && String(n.props?.className || '').includes('chat-drawer')).length, 0)
    assert.equal(leaveCalls, 0)

    // 4. выход из комнаты (новый guard НЕ пушится)
    const pushesBeforeLeave = pushCount
    await fireBack()
    assert.equal(leaveCalls, 1)
    assert.equal(pushCount, pushesBeforeLeave)

    m.unmount()
    assert.equal(backCount, 0)
  })

  it('useLightboxZoom attaches non-passive wheel listener and handles trackpad ctrl+wheel pinch', async () => {
    const rootEl = new EventTarget()
    const wheelOptions = []
    const origAdd = rootEl.addEventListener.bind(rootEl)
    rootEl.addEventListener = (type, fn, opts) => {
      if (type === 'wheel') wheelOptions.push(opts)
      return origAdd(type, fn, opts)
    }
    const stageEl = new EventTarget()
    stageEl.getBoundingClientRect = () => ({ width: 800, height: 600 })

    const rootRef = { current: rootEl }
    const stageRef = { current: stageEl }
    let latest = null
    const m = harness.mount(() => {
      latest = useLightboxZoom({
        enabled: true,
        resetKey: 'item-1',
        rootRef,
        stageRef,
      })
      return null
    })
    await m.flush()

    assert.deepEqual(wheelOptions, [{ passive: false }])
    assert.equal(latest.zoom, 1)

    const pinchEvt = new Event('wheel', { cancelable: true })
    pinchEvt.ctrlKey = true
    pinchEvt.deltaY = -20
    pinchEvt.deltaMode = 0
    rootEl.dispatchEvent(pinchEvt)
    await m.flush()

    assert.equal(pinchEvt.defaultPrevented, true)
    assert.ok(latest.zoom > 1)

    m.unmount()
  })
})
