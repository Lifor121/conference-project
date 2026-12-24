import { describe, it, mock, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { transformSync } from 'esbuild'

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

function createHarness() {
  let stateSlots = []
  let refSlots = []
  let callbackSlots = []
  let memoSlots = []
  let effectSlots = []
  let cursor = { state: 0, ref: 0, callback: 0, memo: 0, effect: 0 }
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
    scheduled = false
    cursor = { state: 0, ref: 0, callback: 0, memo: 0, effect: 0 }
    const raw = renderFn()
    latestResult = raw && typeof raw === 'object' && 'type' in raw ? expandTree(raw) : raw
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

  async function flush(ticks = 35) {
    for (let i = 0; i < ticks; i += 1) {
      await Promise.resolve()
    }
  }

  function mount(fn) {
    stateSlots = []
    refSlots = []
    callbackSlots = []
    memoSlots = []
    effectSlots = []
    renderFn = fn
    mounted = true
    runRender()
    return {
      get current() { return latestResult },
      get tree() { return latestResult },
      rerender(nextFn = renderFn) {
        renderFn = nextFn
        runRender()
      },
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

  return { reactMock, mount, flush }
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
const harness = createHarness()
let testEnv = {}

mock.module('react', { exports: harness.reactMock })
mock.module('react/jsx-runtime', {
  exports: { jsx, jsxs: jsx, Fragment: harness.reactMock.Fragment },
})

mock.module('mediasoup-client', {
  exports: {
    Device: class MockDevice {
      constructor() { this.rtpCapabilities = { codecs: [] } }
      async load() {}
      createSendTransport() {
        return {
          id: 'send-1',
          closed: false,
          on() {},
          off() {},
          close() {},
          async produce({ track }) {
            return {
              id: `prod-${track?.id || '1'}`,
              track,
              closed: false,
              paused: false,
              on() {},
              close() { this.closed = true },
            }
          },
        }
      }
      createRecvTransport() {
        return {
          id: 'recv-1',
          closed: false,
          on() {},
          off() {},
          close() {},
          async consume({ id, producerId, kind }) {
            return { id, producerId, kind, closed: false, on() {}, close() {} }
          },
        }
      }
    },
  },
})

mock.module('../src/signaling/SignalingClient.js', {
  exports: {
    SignalingClient: class MockSignalingClient {
      constructor(opts) {
        this.opts = opts
        this.closed = false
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
        this.status = 'closed'
      }
    },
  },
})

mock.module('../src/audio/deepFilterNet.js', {
  exports: {
    createDeepFilterPipeline: async (rawTrack) => ({
      rawTrack,
      track: rawTrack,
      setEnabled() {},
      async setLevel() {},
      cleanup() {},
    }),
    getSavedDeepFilterEnabled: () => false,
    setSavedDeepFilterEnabled() {},
    getSavedAttenuationDb: () => 25,
    setSavedAttenuationDb() {},
  },
})

const { api } = await import('../src/api/client.js')
const { useRoom } = await import('../src/room/useRoom.js')
const { default: ChatPanel } = await import('../src/components/ChatPanel.jsx')

const originalFetch = globalThis.fetch

function installBrowserGlobals(peerId = 'peer_self_1234') {
  const sessionMap = new Map([['pettyconf:peerId', peerId]])
  const localMap = new Map()
  const win = new EventTarget()
  win.navigation = new EventTarget()
  globalThis.window = win
  Object.defineProperty(globalThis, 'sessionStorage', {
    value: {
      getItem: (k) => sessionMap.get(k) ?? null,
      setItem: (k, v) => sessionMap.set(k, String(v)),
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
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      userAgent: 'Mozilla/5.0',
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [], getAudioTracks: () => [], getVideoTracks: () => [] }),
      },
    },
    configurable: true,
  })
}

describe('api/client.js chat endpoints (M4)', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('опускает Content-Type: application/json для FormData и отправляет JSON-запросы корректно', async () => {
    const calls = []
    globalThis.fetch = async (url, init = {}) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ id: 'res-1' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const fd = new FormData()
    fd.append('peer_id', 'peer_self_1234')
    fd.append('file', new Blob(['hello'], { type: 'text/plain' }), 'hello.txt')
    await api.uploadRoomFile('room-1', new File(['hello'], 'hello.txt', { type: 'text/plain' }), 'peer_self_1234')

    assert.equal(calls[0].url, '/api/rooms/room-1/files')
    assert.equal(calls[0].init.method, 'POST')
    assert.ok(calls[0].init.body instanceof FormData)
    const uploadHeaders = new Headers(calls[0].init.headers || {})
    assert.equal(uploadHeaders.has('Content-Type'), false)

    await api.sendRoomMessage('room-1', {
      peer_id: 'peer_self_1234',
      sender_name: 'Алиса',
      text: 'Тест',
      file_ids: [],
    })
    assert.equal(calls[1].url, '/api/rooms/room-1/messages')
    assert.equal(calls[1].init.method, 'POST')
    const msgHeaders = new Headers(calls[1].init.headers || {})
    assert.equal(msgHeaders.get('Content-Type'), 'application/json')

    await api.getRoomMessages('room-1')
    assert.equal(calls[2].url, '/api/rooms/room-1/messages')
    assert.equal(api.getRoomFileUrl('room-1', 'file-1'), '/api/rooms/room-1/files/file-1')
  })
})

describe('useRoom chat history, unread count, and roomClosed (M4)', () => {
  beforeEach(() => {
    installBrowserGlobals('peer_self_1234')
    testEnv = {
      signalingInstances: [],
      onSignalingRequest: async (method) => {
        if (method === 'join') {
          return {
            routerRtpCapabilities: { codecs: [] },
            iceServers: [],
            peers: [],
          }
        }
        return {}
      },
    }
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('синхронизирует историю асинхронно без блокировки join, дедуплицирует по id, считает непрочитанные и чистится на roomClosed', async () => {
    let resolveHistory
    globalThis.fetch = async (url) => {
      if (url === '/api/rooms/room-chat/messages') {
        return new Promise((resolve) => {
          resolveHistory = (items) =>
            resolve(
              new Response(JSON.stringify(items), {
                status: 200,
                headers: { 'Content-Type': 'application/json' },
              }),
            )
        })
      }
      throw new Error(`Unexpected fetch ${url}`)
    }

    const stoppedTracks = []
    const fakeAudioTrack = {
      id: 'aud-1',
      kind: 'audio',
      enabled: true,
      readyState: 'live',
      stop() {
        this.readyState = 'ended'
        stoppedTracks.push(this.id)
      },
    }
    const session = {
      roomId: 'room-chat',
      displayName: 'Алиса',
      audioEnabled: true,
      videoEnabled: false,
      stream: {
        getAudioTracks: () => [fakeAudioTrack],
        getVideoTracks: () => [],
        getTracks: () => [fakeAudioTrack],
      },
    }

    const hook = harness.mount(() => useRoom({ session }))
    try {
      await hook.flush()

      // join завершился в 'joined' до прихода ответа истории чата
      assert.equal(hook.current.phase, 'joined')
      assert.equal(hook.current.myPeerId, 'peer_self_1234')
      assert.deepEqual(hook.current.chatMessages, [])

      const sig = testEnv.signalingInstances[0]
      // Пока грузится история, по WS приходят: чужое сообщение seq=2, дубликат seq=2, своё seq=3
      const liveMsg2 = {
        id: 'm-2',
        room_id: 'room-chat',
        seq: 2,
        peer_id: 'peer_other_5678',
        sender_name: 'Боб',
        text: 'Живое сообщение',
        attachments: [],
        created_at: '2026-12-24T22:36:00Z',
      }
      const ownMsg3 = {
        id: 'm-3',
        room_id: 'room-chat',
        seq: 3,
        peer_id: 'peer_self_1234',
        sender_name: 'Алиса',
        text: 'Моё сообщение',
        attachments: [],
        created_at: '2026-12-24T22:37:00Z',
      }
      sig.opts.onNotification('chatMessage', liveMsg2)
      sig.opts.onNotification('chatMessage', liveMsg2) // дубликат не увеличивает счётчик
      sig.opts.onNotification('chatMessage', ownMsg3) // своё не увеличивает счётчик
      await hook.flush()

      assert.equal(hook.current.chatUnreadCount, 1)

      // Приходит история (включая старый m-1 и пересекающийся m-2) — порядок seq ASC, непрочитанные не накручиваются
      resolveHistory([
        {
          id: 'm-1',
          room_id: 'room-chat',
          seq: 1,
          peer_id: 'peer_other_5678',
          sender_name: 'Боб',
          text: 'Раннее сообщение',
          attachments: [],
          created_at: '2026-12-24T22:35:00Z',
        },
        liveMsg2,
      ])
      await hook.flush()

      assert.deepEqual(
        hook.current.chatMessages.map((m) => m.id),
        ['m-1', 'm-2', 'm-3'],
      )
      assert.equal(hook.current.chatUnreadCount, 1)

      hook.current.markChatRead()
      await hook.flush()
      assert.equal(hook.current.chatUnreadCount, 0)

      // Уведомление roomClosed закрывает сигналинг, останавливает треки и переводит в error
      sig.opts.onNotification('roomClosed', { roomId: 'room-chat' })
      await hook.flush()

      assert.equal(sig.closed, true)
      assert.ok(stoppedTracks.includes('aud-1'))
      assert.equal(hook.current.phase, 'error')
      assert.equal(hook.current.error, 'Встреча уже закрыта')
    } finally {
      hook.unmount()
    }
  })

  it('ошибка загрузки истории чата попадает только в chatError и не роняет комнату', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ detail: 'Ошибка истории' }), { status: 500 })
    const session = { roomId: 'room-err', displayName: 'Алиса', audioEnabled: false, videoEnabled: false }

    const hook = harness.mount(() => useRoom({ session }))
    try {
      await hook.flush()

      assert.equal(hook.current.phase, 'joined')
      assert.ok(hook.current.chatError)
    } finally {
      hook.unmount()
    }
  })
})

describe('ChatPanel UI (M4)', () => {
  beforeEach(() => {
    installBrowserGlobals('peer_self_1234')
  })

  it('рендерит пустое состояние, сообщения, безопасные превью только для растровых картинок и валидирует файлы/Enter', async () => {
    const sentPayloads = []
    let closedCount = 0

    const emptyMount = harness.mount(() =>
      ChatPanel({
        onClose: () => { closedCount += 1 },
        messages: [],
        myPeerId: 'peer_self_1234',
        sending: false,
        error: null,
        disabled: false,
        onSendMessage: async ({ text, files }) => { sentPayloads.push({ text, files }) },
      }),
    )
    assert.ok(textOf(emptyMount.tree).includes('Сообщений пока нет'))
    emptyMount.unmount()

    const messages = [
      {
        id: 'm1',
        peer_id: 'peer_self_1234',
        sender_name: 'Алиса',
        text: 'Мой текст',
        created_at: '2026-12-24T12:34:00Z',
        attachments: [
          {
            id: 'f-png',
            filename: 'pic.png',
            content_type: 'image/png',
            size_bytes: 2048,
            download_url: '/api/rooms/r1/files/f-png',
          },
          {
            id: 'f-svg',
            filename: 'vector.svg',
            content_type: 'image/svg+xml',
            size_bytes: 512,
            download_url: '/api/rooms/r1/files/f-svg',
          },
        ],
      },
    ]

    const panel = harness.mount(() =>
      ChatPanel({
        onClose: () => { closedCount += 1 },
        messages,
        myPeerId: 'peer_self_1234',
        sending: false,
        error: null,
        disabled: false,
        onSendMessage: async ({ text, files }) => { sentPayloads.push({ text, files }) },
      }),
    )

    const bodyText = textOf(panel.tree)
    assert.ok(bodyText.includes('Алиса'))
    assert.ok(bodyText.includes('(Вы)'))
    assert.ok(bodyText.includes('Мой текст'))
    assert.ok(bodyText.includes('vector.svg'))

    // Превью <img> рендерится ТОЛЬКО для image/png, не для image/svg+xml
    const imgs = findAll(panel.tree, (n) => n.type === 'img')
    assert.equal(imgs.length, 1)
    assert.equal(imgs[0].props.src, '/api/rooms/r1/files/f-png')

    // У изображения есть кнопка раскрытия на весь экран и ссылка скачивания (без дублирующей карточки)
    const previewBtns = findAll(
      panel.tree,
      (n) => n.type === 'button' && String(n.props?.className || '').includes('chat-attachment-preview-btn'),
    )
    assert.equal(previewBtns.length, 1)
    const imgDownloadLink = findAll(
      panel.tree,
      (n) => n.type === 'a' && n.props?.download === 'pic.png',
    )
    assert.equal(imgDownloadLink.length, 1)

    const cardAnchors = findAll(
      panel.tree,
      (n) => n.type === 'a' && String(n.props?.className || '').includes('chat-attachment-card'),
    )
    assert.equal(cardAnchors.length, 1)
    assert.equal(cardAnchors[0].props.download, 'vector.svg')

    // Проверка ограничений файлов: > 25 MiB и > 5 файлов показывают ошибку на русском
    const getFileInput = () =>
      findAll(panel.tree, (n) => n.type === 'input' && n.props?.type === 'file')[0]
    assert.ok(getFileInput())

    const tooBigFile = { name: 'huge.bin', size: 26 * 1024 * 1024, type: 'application/octet-stream' }
    getFileInput().props.onChange({ target: { files: [tooBigFile], value: '' } })
    await panel.flush()
    assert.match(textOf(panel.tree), /25|размер|больш/i)

    // Прикрепляем допустимые файлы -> появляются чипы с кнопкой удаления
    const okFile1 = { name: 'note.txt', size: 100, type: 'text/plain' }
    const okFile2 = { name: 'drop.txt', size: 50, type: 'text/plain' }
    getFileInput().props.onChange({ target: { files: [okFile1, okFile2], value: '' } })
    await panel.flush()
    assert.ok(textOf(panel.tree).includes('note.txt'))
    assert.ok(textOf(panel.tree).includes('drop.txt'))

    // Удаляем второй чип (drop.txt) перед отправкой
    const chipRemoveBtns = findAll(
      panel.tree,
      (n) => n.type === 'button' && String(n.props?.className || '').includes('chat-staged-remove'),
    )
    assert.equal(chipRemoveBtns.length, 2)
    chipRemoveBtns[1].props.onClick()
    await panel.flush()
    assert.ok(textOf(panel.tree).includes('note.txt'))
    assert.equal(textOf(panel.tree).includes('drop.txt'), false)

    // Попытка прикрепить ещё 5 файлов сверх 1 уже прикреплённого (> 5 всего) показывает ошибку
    const fiveMore = Array.from({ length: 5 }, (_, i) => ({
      name: `extra-${i}.txt`,
      size: 10,
      type: 'text/plain',
    }))
    getFileInput().props.onChange({ target: { files: fiveMore, value: '' } })
    await panel.flush()
    assert.match(textOf(panel.tree), /более 5|файл/i)

    // Отправка по Enter без Shift
    const textarea = findAll(panel.tree, (n) => n.type === 'textarea')[0]
    textarea.props.onChange({ target: { value: 'Привет из чата' } })
    await panel.flush()

    let prevented = false
    const taAfter = findAll(panel.tree, (n) => n.type === 'textarea')[0]
    taAfter.props.onKeyDown({
      key: 'Enter',
      shiftKey: false,
      preventDefault: () => { prevented = true },
    })
    await panel.flush()

    assert.equal(prevented, true)
    assert.equal(sentPayloads.length, 1)
    assert.equal(sentPayloads[0].text, 'Привет из чата')
    assert.equal(sentPayloads[0].files.length, 5)
    assert.equal(sentPayloads[0].files[0].name, 'note.txt')

    const closeBtn = findAll(
      panel.tree,
      (n) => n.type === 'button' && String(n.props?.['aria-label'] || n.props?.title || '').includes('Закрыть'),
    )[0]
    assert.ok(closeBtn)
    closeBtn.props.onClick()
    assert.equal(closedCount, 1)
    panel.unmount()
  })

  it('открывает полноэкранный Lightbox, листает ArrowRight/ArrowLeft и закрывается по Escape и кнопке', async () => {
    const messages = [
      {
        id: 'm1',
        peer_id: 'peer_other',
        sender_name: 'Боб',
        text: '',
        created_at: '2026-12-24T12:00:00Z',
        attachments: [
          {
            id: 'img-1',
            filename: 'first.png',
            content_type: 'image/png',
            size_bytes: 1024,
            download_url: '/api/rooms/r1/files/img-1',
          },
          {
            id: 'img-2',
            filename: 'second.webp',
            content_type: 'image/webp',
            size_bytes: 2048,
            download_url: '/api/rooms/r1/files/img-2',
          },
        ],
      },
    ]

    const panel = harness.mount(() =>
      ChatPanel({
        messages,
        myPeerId: 'peer_self_1234',
      }),
    )

    try {
      assert.equal(findAll(panel.tree, (n) => n.props?.role === 'dialog').length, 0)

      const previewBtns = findAll(
        panel.tree,
        (n) => n.type === 'button' && String(n.props?.className || '').includes('chat-attachment-preview-btn'),
      )
      assert.equal(previewBtns.length, 2)

      previewBtns[0].props.onClick()
      await panel.flush()

      const dialog = findAll(panel.tree, (n) => n.props?.role === 'dialog')[0]
      assert.ok(dialog)
      assert.ok(textOf(dialog).includes('first.png'))
      assert.ok(textOf(dialog).includes('1 / 2'))
      const modalImg = findAll(dialog, (n) => n.type === 'img')[0]
      assert.equal(modalImg.props.src, '/api/rooms/r1/files/img-1')
      const downloadBtn = findAll(dialog, (n) => n.type === 'a' && n.props?.download === 'first.png')[0]
      assert.ok(downloadBtn)

      // Навигация стрелками вправо и влево
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowRight', preventDefault() {} }))
      await panel.flush()
      let updatedDialog = findAll(panel.tree, (n) => n.props?.role === 'dialog')[0]
      assert.ok(textOf(updatedDialog).includes('second.webp'))
      assert.ok(textOf(updatedDialog).includes('2 / 2'))

      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'ArrowLeft', preventDefault() {} }))
      await panel.flush()
      updatedDialog = findAll(panel.tree, (n) => n.props?.role === 'dialog')[0]
      assert.ok(textOf(updatedDialog).includes('first.png'))

      // Закрытие по Escape
      window.dispatchEvent(Object.assign(new Event('keydown'), { key: 'Escape', preventDefault() {} }))
      await panel.flush()
      assert.equal(findAll(panel.tree, (n) => n.props?.role === 'dialog').length, 0)

      // Повторное открытие и закрытие по кнопке
      findAll(
        panel.tree,
        (n) => n.type === 'button' && String(n.props?.className || '').includes('chat-attachment-preview-btn'),
      )[1].props.onClick()
      await panel.flush()
      updatedDialog = findAll(panel.tree, (n) => n.props?.role === 'dialog')[0]
      assert.ok(updatedDialog)
      const closeBtn = findAll(
        updatedDialog,
        (n) => n.type === 'button' && n.props?.['aria-label'] === 'Закрыть просмотр',
      )[0]
      assert.ok(closeBtn)
      closeBtn.props.onClick()
      await panel.flush()
      assert.equal(findAll(panel.tree, (n) => n.props?.role === 'dialog').length, 0)
    } finally {
      panel.unmount()
    }
  })

  it('группирует последовательные сообщения, делает ссылки кликабельными и принимает файлы из буфера обмена', async () => {
    const sent = []
    const messages = [
      {
        id: 'g-1',
        peer_id: 'peer_other',
        sender_name: 'Боб',
        text: 'Смотри https://example.com/docs.',
        created_at: '2026-12-24T12:00:00Z',
        attachments: [],
      },
      {
        id: 'g-2',
        peer_id: 'peer_other',
        sender_name: 'Боб',
        text: 'Второе подряд',
        created_at: '2026-12-24T12:01:30Z',
        attachments: [],
      },
      {
        id: 'g-3',
        peer_id: 'peer_other',
        sender_name: 'Боб',
        text: 'Через 10 минут',
        created_at: '2026-12-24T12:12:00Z',
        attachments: [],
      },
    ]

    const panel = harness.mount(() =>
      ChatPanel({
        messages,
        myPeerId: 'peer_self_1234',
        onSendMessage: async (payload) => { sent.push(payload) },
      }),
    )

    try {
      const articles = findAll(panel.tree, (n) => n.type === 'article')
      assert.equal(articles.length, 3)
      assert.equal(String(articles[0].props.className).includes('is-grouped'), false)
      assert.equal(String(articles[1].props.className).includes('is-grouped'), true)
      assert.equal(String(articles[2].props.className).includes('is-grouped'), false)

      // У сгруппированного сообщения не повторяется имя автора
      assert.equal(findAll(articles[1], (n) => String(n.props?.className || '').includes('chat-message-author')).length, 0)

      // Ссылка кликабельна, без хвостовой точки и с rel="noopener noreferrer"
      const link = findAll(articles[0], (n) => n.type === 'a' && String(n.props?.className || '').includes('chat-message-link'))[0]
      assert.ok(link)
      assert.equal(link.props.href, 'https://example.com/docs')
      assert.equal(link.props.rel, 'noopener noreferrer')
      assert.equal(link.props.target, '_blank')
      assert.equal(textOf(link), 'https://example.com/docs')

      // Вставка файла из буфера обмена (onPaste)
      const form = findAll(panel.tree, (n) => n.type === 'form')[0]
      const pastedFile = { name: 'screenshot.png', size: 512, type: 'image/png' }
      let pastePrevented = false
      form.props.onPaste({
        clipboardData: { files: [pastedFile] },
        preventDefault: () => { pastePrevented = true },
      })
      await panel.flush()

      assert.equal(pastePrevented, true)
      assert.ok(textOf(panel.tree).includes('screenshot.png'))

      findAll(panel.tree, (n) => n.type === 'form')[0].props.onSubmit({ preventDefault() {} })
      await panel.flush()
      assert.equal(sent.length, 1)
      assert.equal(sent[0].files[0].name, 'screenshot.png')
    } finally {
      panel.unmount()
    }
  })
})
