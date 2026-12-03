// WebSocket-клиент signaling-протокола (см. docs/PROTOCOL.md).
// Автоматически переподключается (backoff + HTTP-проба сети + navigator.connection),
// ловит half-open сокеты через app-level ping watchdog; останавливается при close() или коде 4000.
// Статусы (onStatusChange): 'connecting' | 'open' | 'reconnecting' | 'closed' | 'replaced'

const RECONNECT_BASE_MS = 1000
const RECONNECT_MAX_MS = 10000
const CLOSE_CODE_REPLACED = 4000
const CLOSE_CODE_RECONNECT = 4001 // обрыв/пересборка: сервер хранит сессию в grace-периоде
const CLOSE_CODE_HANDSHAKE_ERROR = 4002 // ошибка параметров рукопожатия: реконнект бессмыслен
const CLOSE_CODE_LEAVE = 1000     // явный выход: сервер удаляет участника сразу

const NET_PROBE_INTERVAL_MS = 1000
const NET_PROBE_TIMEOUT_MS = 2500
const NET_PROBE_MIN_ATTEMPT_GAP_MS = 1500 // не прерываем свежую попытку подключения
const FAST_PROBE_RETRY_MS = 2000

// Переход между этими типами сети почти наверняка рвёт старый TCP/TLS и медиа-транспорты
const NET_TYPES = new Set(['wifi', 'cellular', 'ethernet'])

const isOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false
const netConnection = () =>
  typeof navigator !== 'undefined' ? navigator.connection ?? null : null

export class SignalingClient {
  constructor({
    roomId, peerId, onNotification, onOpen, onStatusChange, onReplaced,
    requestTimeoutMs = 10000,
    pingSilenceMs = 15000,
    fastSilenceMs = 7000, // сервер пингует каждые 5 с: 7 с тишины запускает быструю HTTP-пробу
    probeNetwork,
  }) {
    this.roomId = roomId
    this.peerId = peerId
    this.onNotification = onNotification
    this.onOpen = onOpen
    this.onStatusChange = onStatusChange
    this.onReplaced = onReplaced
    this.requestTimeoutMs = requestTimeoutMs
    this.pingSilenceMs = pingSilenceMs
    this.fastSilenceMs = fastSilenceMs
    this._probeNetworkImpl = probeNetwork ?? this._defaultProbeNetwork.bind(this)

    this.probeTimer = 0
    this._probeBusy = false
    this._fastProbeAt = 0
    this._lastConnectAt = 0

    this.nextId = 1
    this.pending = new Map()
    this.closedByUs = false
    this.status = 'connecting'
    this.everOpened = false
    this.attempt = 0
    this.retryTimer = 0
    this.ws = null
    this._ignoredCloseSockets = new WeakSet()
    this._resetReady()
    this._lastMessageAt = Date.now()

    this._onOffline = () => {
      if (this.terminal) return
      this._teardown('Сеть недоступна')
      if (!this.terminal) this._scheduleReconnect()
    }
    this._onOnline = () => this.connectNow()
    window.addEventListener('offline', this._onOffline)
    window.addEventListener('online', this._onOnline)

    // Смена типа сети (Wi-Fi <-> LTE) может не вызывать offline/online, но старый сокет умирает
    const conn = netConnection()
    this._netType = conn?.type ?? null
    this._netEffType = conn?.effectiveType ?? null
    this._onNetChange = () => {
      const c = netConnection()
      const type = c?.type ?? null
      const effType = c?.effectiveType ?? null
      const prevType = this._netType
      const prevEffType = this._netEffType
      this._netType = type
      this._netEffType = effType
      if (this.terminal) return
      const typeSwitched = NET_TYPES.has(prevType) && NET_TYPES.has(type) && prevType !== type
      // effectiveType учитываем только без type (десктоп), чтобы колебание 4g->3g не рвало сокет
      const effTypeSwitched = !type && Boolean(prevEffType && effType && prevEffType !== effType)
      if (typeSwitched || effTypeSwitched) {
        this.forceReconnect()
      }
    }
    conn?.addEventListener?.('change', this._onNetChange)

    this._watchdog = setInterval(
      () => this._checkSilence(),
      Math.min(1000, Math.max(50, Math.round(this.pingSilenceMs / 5))),
    )

    this._connect()
  }

  _setStatus(status) {
    if (this.status === status) return
    this.status = status
    if (status !== 'reconnecting') this._stopProbeLoop()
    this.onStatusChange?.(status)
  }

  get terminal() {
    return this.closedByUs || this.status === 'replaced' || this.status === 'closed'
  }

  _resetReady() {
    const settle = {}
    this.ready = new Promise((resolve, reject) => {
      settle.resolve = (v) => {
        if (this._settle === settle) this._settle = null
        resolve(v)
      }
      settle.reject = (err) => {
        if (this._settle === settle) this._settle = null
        reject(err)
      }
    })
    this.ready.catch(() => {}) // reject без ждущих не должен давать unhandled rejection
    this._settle = settle
    return settle
  }

  _cleanupLifecycle() {
    clearInterval(this._watchdog)
    clearTimeout(this.retryTimer)
    this._stopProbeLoop()
    window.removeEventListener('online', this._onOnline)
    window.removeEventListener('offline', this._onOffline)
    netConnection()?.removeEventListener?.('change', this._onNetChange)
  }

  _connect() {
    if (this.terminal) return
    if (this.ws) this._teardown('Соединение перезапущено')
    this._setStatus(this.everOpened ? 'reconnecting' : 'connecting')

    // Пока браузер считает, что сети нет, ждём online с периодической перепроверкой
    if (isOffline()) {
      if (!this._settle) this._resetReady()
      clearTimeout(this.retryTimer)
      this.retryTimer = setTimeout(() => this._connect(), 3000)
      return
    }

    this._lastConnectAt = Date.now()
    const settle = !this.ws && this._settle ? this._settle : this._resetReady()

    const proto = location.protocol === 'https:' ? 'wss' : 'ws'
    let url = `${proto}://${location.host}/ws?roomId=${encodeURIComponent(this.roomId)}`
    if (this.peerId) url += `&peerId=${encodeURIComponent(this.peerId)}`

    const ws = new WebSocket(url)
    this.ws = ws
    this._lastMessageAt = Date.now()

    ws.onopen = () => {
      if (ws !== this.ws) return // событие устаревшего сокета
      this.attempt = 0
      this.everOpened = true
      this._setStatus('open')
      settle.resolve()
      this.onOpen?.()
    }

    ws.onerror = () => {
      if (ws !== this.ws) return
      settle.reject(new Error('Не удалось подключиться к серверу'))
    }

    ws.onmessage = (event) => {
      if (ws !== this.ws) return
      this._lastMessageAt = Date.now()
      let msg
      try {
        msg = JSON.parse(event.data)
      } catch {
        return
      }
      if (msg.notification === 'ping') return // метка живого соединения, наверх не нужна
      if (msg.id != null && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id)
        this.pending.delete(msg.id)
        msg.ok
          ? resolve(msg.data)
          : reject(Object.assign(new Error(msg.error), { code: msg.code ?? null }))
      } else if (msg.notification) {
        this.onNotification?.(msg.notification, msg.data ?? {})
      }
    }

    ws.onclose = (event) => {
      settle.reject(new Error('Соединение с сервером потеряно')) // no-op, если уже был open

      if (ws !== this.ws) {
        if (
          event.code === CLOSE_CODE_REPLACED &&
          !this._ignoredCloseSockets.has(ws) &&
          !this.terminal
        ) {
          this._teardown('Подключение перенесено в другую вкладку', { reconnect: false })
          this._cleanupLifecycle()
          this._setStatus('replaced')
          this.onReplaced?.()
        }
        return
      }
      for (const { reject } of this.pending.values()) {
        reject(new Error('Соединение с сервером потеряно'))
      }
      this.pending.clear()

      if (this.closedByUs) {
        this._setStatus('closed')
        return
      }
      if (this.terminal) return
      if (event.code === CLOSE_CODE_HANDSHAKE_ERROR) {
        // Ошибка рукопожатия (roomId/peerId) терминальна — реконнект не поможет
        this._cleanupLifecycle()
        this._setStatus('closed')
        return
      }
      if (event.code === CLOSE_CODE_REPLACED) {
        // Не переподключаемся, чтобы дубликат вкладки не воевал за сессию
        this._cleanupLifecycle()
        this._setStatus('replaced')
        this.onReplaced?.()
        return
      }
      this._scheduleReconnect()
    }
  }

  _teardown(reason, { reconnect = true, code = CLOSE_CODE_RECONNECT } = {}) {
    this._settle?.reject(new Error(reason))
    for (const { reject } of this.pending.values()) {
      reject(new Error(reason))
    }
    this.pending.clear()

    const ws = this.ws
    if (!ws) return
    if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
      // Инициировали закрытие сами: поздний 4000 от adoptSameIdPeer для этого сокета игнорируем
      this._ignoredCloseSockets.add(ws)
    }
    if (reconnect) this.ws = null // игнорируем запоздалые события старого сокета
    try {
      ws.close(code, reconnect ? 'reconnect' : 'leave')
    } catch {
      // сокет уже закрыт
    }
  }

  _checkSilence() {
    if (this.terminal || !this.ws) return
    const silentFor = Date.now() - this._lastMessageAt
    if (silentFor < this.pingSilenceMs) {
      if (this.status === 'open' && silentFor >= this.fastSilenceMs) {
        this._probeFast()
      }
      return
    }

    if (this.status === 'open') {
      // Сервер обязан слать ping, тишина дольше pingSilenceMs = half-open соединение
      this.forceReconnect()
      return
    }
    if (this.ws.readyState === WebSocket.CONNECTING || this.ws.readyState === WebSocket.CLOSING) {
      this._teardown('Подключение зависло')
      this._scheduleReconnect()
    }
  }

  _scheduleReconnect() {
    if (this.terminal) return
    this._setStatus('reconnecting')
    clearTimeout(this.retryTimer)
    const delay = Math.min(RECONNECT_BASE_MS * 2 ** this.attempt, RECONNECT_MAX_MS)
    this.attempt += 1
    const jitter = delay * (0.75 + Math.random() * 0.5)
    this.retryTimer = setTimeout(() => this._connect(), jitter)
    this._startProbeLoop()
  }

  // Зондируем `/` (а не `/ws`), чтобы не спамить 404 в DevTools; ответ < 500 подтверждает доступность хоста
  async _defaultProbeNetwork() {
    if (typeof fetch !== 'function') return false
    const url = `${location.protocol}//${location.host}/?netprobe=${Date.now()}`
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), NET_PROBE_TIMEOUT_MS)
    try {
      const res = await fetch(url, { method: 'HEAD', cache: 'no-store', signal: ac.signal })
      return res.status < 500
    } catch {
      return false
    } finally {
      clearTimeout(timer)
    }
  }

  async _probeOnce() {
    if (this._probeBusy) return false
    this._probeBusy = true
    try {
      return Boolean(await this._probeNetworkImpl())
    } catch {
      return false
    } finally {
      this._probeBusy = false
    }
  }

  _startProbeLoop() {
    if (this.probeTimer || this.terminal) return
    this.probeTimer = setInterval(() => { this._probeTick() }, NET_PROBE_INTERVAL_MS)
  }

  _stopProbeLoop() {
    clearInterval(this.probeTimer)
    this.probeTimer = 0
  }

  async _probeTick() {
    if (this.terminal || this.status !== 'reconnecting') {
      this._stopProbeLoop()
      return
    }
    if (!(await this._probeOnce())) return
    if (this.terminal || this.status !== 'reconnecting') return
    if (Date.now() - this._lastConnectAt < NET_PROBE_MIN_ATTEMPT_GAP_MS) return
    this.connectNow()
  }

  // Если при тишине в открытом сокете HTTP-проба проходит — сокет half-open, пересоздаём сразу
  _probeFast() {
    const now = Date.now()
    if (now - this._fastProbeAt < FAST_PROBE_RETRY_MS) return
    this._fastProbeAt = now
    this._probeOnce().then((up) => {
      if (!up) return
      if (this.terminal || this.status !== 'open') return
      if (Date.now() - this._lastMessageAt < this.fastSilenceMs) return
      this.forceReconnect()
    })
  }

  connectNow() {
    if (this.terminal || this.status === 'open') return
    this.attempt = 0
    clearTimeout(this.retryTimer)
    this._connect()
  }

  forceReconnect() {
    if (this.terminal) return
    this.attempt = 0
    clearTimeout(this.retryTimer)
    this._connect()
  }

  async request(method, data = {}) {
    await this.ready
    if (this.ws?.readyState !== WebSocket.OPEN) throw new Error('Соединение не открыто')
    return new Promise((resolve, reject) => {
      const id = this.nextId++
      const timer = setTimeout(() => {
        // Таймаут не даёт зависнуть join и цепочке авто-реконнекта при потере пакета
        this.pending.delete(id)
        reject(new Error(`Превышено время ожидания ответа: ${method}`))
      }, this.requestTimeoutMs)
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v) },
        reject: (e) => { clearTimeout(timer); reject(e) },
      })
      this.ws.send(JSON.stringify({ id, method, data }))
    })
  }

  close() {
    if (this.closedByUs) return
    this.closedByUs = true
    this._cleanupLifecycle()
    this._sayGoodbye()
    this._teardown('Соединение закрыто', { reconnect: false, code: CLOSE_CODE_LEAVE })
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) {
      this._setStatus('closed')
    }
  }

  // Явный fire-and-forget leave, чтобы сервер не ждал grace при потере close-фрейма
  _sayGoodbye() {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) return
    try {
      ws.send(JSON.stringify({ id: this.nextId++, method: 'leave', data: {} }))
    } catch {
      // сокет уже закрывается
    }
  }
}
