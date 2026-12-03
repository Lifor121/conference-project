import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'

class MockWebSocket {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3

  constructor(url) {
    this.url = url
    this.readyState = MockWebSocket.CONNECTING
    this.sent = []
    this.closedWith = null
    this.onopen = null
    this.onerror = null
    this.onclose = null
    this.onmessage = null
    MockWebSocket.instances.push(this)
  }

  send(data) {
    this.sent.push(JSON.parse(data))
  }

  close(code, reason) {
    this.closedWith = { code, reason }
    if (this.readyState === MockWebSocket.CLOSED) return
    this.readyState = MockWebSocket.CLOSED
  }

  triggerOpen() {
    this.readyState = MockWebSocket.OPEN
    this.onopen?.()
  }

  triggerMessage(payload) {
    this.onmessage?.({ data: JSON.stringify(payload) })
  }

  triggerClose(code = 1006, reason = '') {
    this.readyState = MockWebSocket.CLOSED
    this.onclose?.({ code, reason })
  }
}
MockWebSocket.instances = []

function installGlobals({ onLine = true, conn = null } = {}) {
  const win = new EventTarget()
  globalThis.window = win
  globalThis.location = { protocol: 'https:', host: 'vc.example.test' }
  globalThis.WebSocket = MockWebSocket
  const nav = { onLine, connection: conn }
  Object.defineProperty(globalThis, 'navigator', {
    value: nav,
    configurable: true,
    writable: true,
  })
  return { win, nav }
}

const { SignalingClient } = await import('../src/signaling/SignalingClient.js')

describe('SignalingClient', () => {
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    MockWebSocket.instances = []
    installGlobals()
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('keeps ready pending across offline polls and resolves once online socket opens (M4 #1)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { win, nav } = installGlobals({ onLine: false })

    const client = new SignalingClient({
      roomId: 'room-1',
      peerId: 'peer-1234',
      probeNetwork: async () => false,
    })
    t.after(() => client.close())

    assert.equal(client.status, 'connecting')
    assert.equal(MockWebSocket.instances.length, 0)

    let settled = false
    const reqPromise = client.request('join', { displayName: 'Alice' }).then((res) => {
      settled = true
      return res
    })

    // 3-секундный оффлайн-опрос не должен сбрасывать или реджектить исходный ready
    t.mock.timers.tick(3100)
    await Promise.resolve()
    assert.equal(MockWebSocket.instances.length, 0)
    assert.equal(settled, false)

    nav.onLine = true
    win.dispatchEvent(new Event('online'))
    assert.equal(MockWebSocket.instances.length, 1)

    const ws = MockWebSocket.instances[0]
    ws.triggerOpen()
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(ws.sent.length, 1)
    assert.equal(ws.sent[0].method, 'join')
    ws.triggerMessage({ id: ws.sent[0].id, ok: true, data: { joined: true } })

    const res = await reqPromise
    assert.deepEqual(res, { joined: true })
  })

  it('forceReconnect tears down active socket, updates status to reconnecting, and handles offline mode (M4 #1)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { nav } = installGlobals({ onLine: true })
    const statuses = []

    const client = new SignalingClient({
      roomId: 'room-1',
      peerId: 'peer-1234',
      onStatusChange: (s) => statuses.push(s),
      probeNetwork: async () => false,
    })
    t.after(() => client.close())

    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()
    assert.equal(client.status, 'open')

    nav.onLine = false
    client.forceReconnect()

    assert.deepEqual(ws1.closedWith, { code: 4001, reason: 'reconnect' })
    assert.equal(client.status, 'reconnecting')
    assert.ok(statuses.includes('reconnecting'))
    assert.equal(MockWebSocket.instances.length, 1)

    // После forceReconnect в оффлайне request() должен ждать восстановления сети, а не падать синхронно
    let resolved = false
    const pendingReq = client.request('pingCheck').then((v) => {
      resolved = true
      return v
    })
    await Promise.resolve()
    assert.equal(resolved, false)

    nav.onLine = true
    client.connectNow()
    assert.equal(MockWebSocket.instances.length, 2)
    const ws2 = MockWebSocket.instances[1]
    ws2.triggerOpen()
    await Promise.resolve()
    await Promise.resolve()

    assert.equal(ws2.sent[0].method, 'pingCheck')
    ws2.triggerMessage({ id: ws2.sent[0].id, ok: true, data: { ok: 1 } })
    assert.deepEqual(await pendingReq, { ok: 1 })
  })

  it('ignores self-induced 4000 on intentionally torn down socket (M4 #1)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    let replacedCount = 0
    const client = new SignalingClient({
      roomId: 'room-1',
      peerId: 'peer-1234',
      onReplaced: () => { replacedCount += 1 },
      probeNetwork: async () => false,
    })
    t.after(() => client.close())

    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()

    // Клиент сам инициирует reconnect, пока ws1 ещё OPEN
    client.forceReconnect()
    const ws2 = MockWebSocket.instances[1]
    assert.ok(ws2)

    // Сервер успел ответить 4000 на старый ws1 из-за adoptSameIdPeer для ws2 — игнорируем
    ws1.triggerClose(4000, 'replaced')
    assert.equal(replacedCount, 0)
    assert.notEqual(client.status, 'replaced')

    ws2.triggerOpen()
    assert.equal(client.status, 'open')
  })

  it('handles server-initiated 4000 when socket was already CLOSING before forceReconnect (M4 #1)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    let replacedCount = 0
    const client = new SignalingClient({
      roomId: 'room-1',
      peerId: 'peer-1234',
      onReplaced: () => { replacedCount += 1 },
      probeNetwork: async () => false,
    })
    t.after(() => client.close())

    const ws1 = MockWebSocket.instances[0]
    ws1.triggerOpen()

    // Сервер начал закрывать ws1 (CLOSING) до того, как клиент вызвал forceReconnect
    ws1.readyState = MockWebSocket.CLOSING
    client.forceReconnect()
    const ws2 = MockWebSocket.instances[1]

    ws1.triggerClose(4000, 'replaced')
    assert.equal(replacedCount, 1)
    assert.equal(client.status, 'replaced')
    assert.equal(client.terminal, true)
    assert.deepEqual(ws2.closedWith, { code: 4001, reason: 'leave' })

    // Запоздалое закрытие ws2 не должно сбить терминальный статус replaced
    ws2.triggerClose(4001, 'leave')
    assert.equal(client.status, 'replaced')
  })

  it('treats close code 4002 as terminal, cleans lifecycle, and stops retries (M4 #2)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const { win } = installGlobals({ onLine: true, conn: new EventTarget() })
    const statuses = []

    const client = new SignalingClient({
      roomId: 'room-1',
      peerId: 'bad',
      onStatusChange: (s) => statuses.push(s),
      probeNetwork: async () => true,
    })
    t.after(() => client.close())

    const ws = MockWebSocket.instances[0]
    const reqErr = assert.rejects(() => client.request('join'), /потеряно/)

    ws.triggerClose(4002, 'Invalid peerId')
    await reqErr

    assert.equal(client.status, 'closed')
    assert.equal(client.terminal, true)
    assert.ok(statuses.includes('closed'))

    // Ни таймеры, ни online, ни forceReconnect не должны пересоздавать сокет
    t.mock.timers.tick(30000)
    win.dispatchEvent(new Event('online'))
    client.forceReconnect()
    client.connectNow()
    assert.equal(MockWebSocket.instances.length, 1)
  })

  it('watchdog closes stuck CLOSING socket once and schedules reconnect (M4 #3)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const client = new SignalingClient({
      roomId: 'room-1',
      peerId: 'peer-1234',
      pingSilenceMs: 250,
      probeNetwork: async () => false,
    })
    t.after(() => client.close())

    const ws = MockWebSocket.instances[0]
    ws.readyState = MockWebSocket.CLOSING

    t.mock.timers.tick(300)
    assert.equal(client.ws, null)
    assert.equal(client.status, 'reconnecting')
    assert.equal(client.attempt, 1)

    // Повторный тик watchdog не должен заново увеличивать attempt для уже сброшенного сокета
    t.mock.timers.tick(100)
    assert.equal(client.attempt, 1)
  })

  it('_defaultProbeNetwork hits /?netprobe= with HEAD and checks status < 500 (M4 #3)', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'] })
    const calls = []
    let nextResponse = { status: 200 }
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      if (nextResponse instanceof Error) throw nextResponse
      return nextResponse
    }

    const client = new SignalingClient({ roomId: 'room-1', peerId: 'peer-1234' })
    t.after(() => client.close())

    assert.equal(await client._defaultProbeNetwork(), true)
    assert.match(calls[0].url, /^https:\/\/vc\.example\.test\/\?netprobe=\d+$/)
    assert.equal(calls[0].init.method, 'HEAD')
    assert.equal(calls[0].init.cache, 'no-store')

    nextResponse = { status: 404 }
    assert.equal(await client._defaultProbeNetwork(), true)

    nextResponse = { status: 502 }
    assert.equal(await client._defaultProbeNetwork(), false)

    nextResponse = new Error('network down')
    assert.equal(await client._defaultProbeNetwork(), false)
  })
})
