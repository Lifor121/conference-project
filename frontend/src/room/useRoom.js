import { useCallback, useEffect, useRef, useState } from 'react'
import { Device } from 'mediasoup-client'
import { api } from '../api/client.js'
import { SignalingClient } from '../signaling/SignalingClient.js'
import {
  createDeepFilterPipeline,
  getSavedDeepFilterEnabled,
  setSavedDeepFilterEnabled,
  getSavedAttenuationDb,
  setSavedAttenuationDb,
} from '../audio/deepFilterNet.js'

const ERROR_TEXT = {
  room_not_found: 'Встреча не найдена',
  room_closed: 'Встреча уже закрыта',
  room_full: 'Встреча заполнена',
}

const JOIN_RETRY_BASE_MS = 1000
const JOIN_RETRY_MAX_MS = 8000

// Конечный таймаут для produce(), иначе при мёртвой сети повиснет авто-реконнект
const PRODUCE_TIMEOUT_MS = 15000

function produceWithTimeout(transport, options, label, getSignaling, isStale) {
  let timedOut = false
  const cleanupOrphan = (p) => {
    try {
      if (!p.closed) p.close()
    } catch {
      // продюсер мог уже закрыться вместе с транспортом
    }
    getSignaling()?.request('closeProducer', { producerId: p.id }).catch(() => {})
  }
  const producePromise = transport.produce(options).then((p) => {
    if (timedOut || transport.closed || isStale?.()) {
      cleanupOrphan(p)
      throw new Error(`${label}: публикация отменена`)
    }
    return p
  })
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      timedOut = true
      reject(new Error(`${label}: превышено время ожидания (${PRODUCE_TIMEOUT_MS / 1000}с)`))
    }, PRODUCE_TIMEOUT_MS)
    producePromise.then(
      (value) => { clearTimeout(timer); resolve(value) },
      (err) => { clearTimeout(timer); reject(err) },
    )
  })
}

// Стабильный peerId на вкладку в sessionStorage — сервер опознает участника после обрыва/F5
const PEER_ID_KEY = 'pettyconf:peerId'

function getStablePeerId() {
  let id = null
  try {
    id = sessionStorage.getItem(PEER_ID_KEY) || sessionStorage.getItem('vc:peerId')
  } catch {
    // приватный режим без доступа к sessionStorage
  }
  if (!id || !/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
    id = crypto.randomUUID?.() ?? `peer-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
    try {
      sessionStorage.setItem(PEER_ID_KEY, id)
    } catch {
      // работаем без сохранения peerId между перезагрузками
    }
  }
  return id
}

// На мобильных браузерах getDisplayMedia отсутствует или заблокирован
export function isScreenShareSupported() {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getDisplayMedia) {
    return false
  }
  const isMobile =
    /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
    (/Macintosh/i.test(navigator.userAgent || '') && (navigator.maxTouchPoints || 0) > 1)
  return !isMobile
}

const isScreenVideo = (p) => p?.source === 'screen' && p?.kind === 'video'
const isTrackLive = (t) => Boolean(t && t.readyState !== 'ended')

function mergeChatMessages(prev, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return prev
  const byId = new Map()
  for (const msg of prev) {
    if (msg?.id) byId.set(msg.id, msg)
  }
  for (const msg of incoming) {
    if (msg?.id) byId.set(msg.id, msg)
  }
  const merged = [...byId.values()]
  merged.sort((a, b) => {
    const seqA = typeof a.seq === 'number' ? a.seq : Number.MAX_SAFE_INTEGER
    const seqB = typeof b.seq === 'number' ? b.seq : Number.MAX_SAFE_INTEGER
    if (seqA !== seqB) return seqA - seqB
    return String(a.id).localeCompare(String(b.id))
  })
  return merged
}

// remotePeers: [{ id, displayName, tracks: { 'webcam:audio' | 'webcam:video' | 'screen:video': MediaStreamTrack }, detached: boolean, screenProducerId: string | null }]
export function useRoom({ session }) {
  const rawInitialAudio = session.stream?.getAudioTracks()[0] ?? null
  const rawInitialVideo = session.stream?.getVideoTracks()[0] ?? null
  const initialAudioTrack = session.audioEnabled && isTrackLive(rawInitialAudio) ? rawInitialAudio : null
  const initialVideoTrack = session.videoEnabled && isTrackLive(rawInitialVideo) ? rawInitialVideo : null

  const [myPeerId] = useState(() => getStablePeerId())
  const [phase, setPhase] = useState('connecting') // connecting | joined | reconnecting | error
  const phaseRef = useRef('connecting')
  const setPhaseSafe = (p) => { phaseRef.current = p; setPhase(p) }
  const [error, setError] = useState(null)
  const [remotePeers, setRemotePeers] = useState([])
  const [watchedScreens, setWatchedScreens] = useState(() => new Set())

  const [chatMessages, setChatMessages] = useState([])
  const [chatUnreadCount, setChatUnreadCount] = useState(0)
  const [chatError, setChatError] = useState(null)
  const [chatSending, setChatSending] = useState(false)
  const [chatClosed, setChatClosed] = useState(false)
  const [chatOpen, setChatOpenState] = useState(false)
  const chatOpenRef = useRef(false)
  const chatClosedRef = useRef(false)
  const chatMessageIdsRef = useRef(new Set())
  const deletedChatMessageIdsRef = useRef(new Set())
  const unreadChatMessageIdsRef = useRef(new Set())
  const chatSyncTokenRef = useRef(0)

  const setChatOpen = useCallback((open) => {
    const next = Boolean(open)
    chatOpenRef.current = next
    setChatOpenState(next)
    if (next) {
      unreadChatMessageIdsRef.current.clear()
      setChatUnreadCount(0)
    }
  }, [])

  const markChatRead = useCallback(() => {
    unreadChatMessageIdsRef.current.clear()
    setChatUnreadCount(0)
  }, [])

  const syncChatHistory = useCallback(async (roomId) => {
    const token = ++chatSyncTokenRef.current
    try {
      const messages = await api.getRoomMessages(roomId)
      if (token !== chatSyncTokenRef.current) return
      if (Array.isArray(messages)) {
        const filtered = messages.filter(
          (msg) => msg?.id && !deletedChatMessageIdsRef.current.has(msg.id),
        )
        for (const msg of filtered) {
          chatMessageIdsRef.current.add(msg.id)
        }
        setChatMessages((prev) => mergeChatMessages(prev, filtered))
      }
      setChatError(null)
    } catch (err) {
      if (token !== chatSyncTokenRef.current) return
      setChatError(err?.message || 'Не удалось загрузить историю чата')
    }
  }, [])

  const sendChatMessage = useCallback(async ({ text = '', files = [] } = {}) => {
    if (chatClosedRef.current || phaseRef.current === 'error') {
      const err = new Error('Встреча уже закрыта')
      setChatError(err.message)
      throw err
    }
    const trimmedText = typeof text === 'string' ? text.trim() : ''
    const fileList = Array.isArray(files) ? files : []
    if (!trimmedText && fileList.length === 0) {
      const err = new Error('Введите сообщение или выберите файл')
      setChatError(err.message)
      throw err
    }
    setChatSending(true)
    setChatError(null)
    try {
      const fileIds = []
      for (const file of fileList) {
        const uploaded = await api.uploadRoomFile(session.roomId, file, myPeerId)
        if (uploaded?.id) fileIds.push(uploaded.id)
      }
      const created = await api.sendRoomMessage(session.roomId, {
        peer_id: myPeerId,
        sender_name: session.displayName,
        text: trimmedText,
        file_ids: fileIds,
      })
      if (created?.id && !deletedChatMessageIdsRef.current.has(created.id)) {
        chatMessageIdsRef.current.add(created.id)
        setChatMessages((prev) => mergeChatMessages(prev, [created]))
      }
      return created
    } catch (err) {
      setChatError(err?.message || 'Не удалось отправить сообщение')
      throw err
    } finally {
      setChatSending(false)
    }
  }, [session.roomId, session.displayName, myPeerId])

  const deleteChatMessage = useCallback(async (messageId) => {
    if (!messageId) return false
    if (chatClosedRef.current || phaseRef.current === 'error') {
      const err = new Error('Встреча уже закрыта')
      setChatError(err.message)
      throw err
    }
    setChatError(null)
    try {
      await api.deleteRoomMessage(session.roomId, messageId, myPeerId)
      deletedChatMessageIdsRef.current.add(messageId)
      chatMessageIdsRef.current.add(messageId)
      if (unreadChatMessageIdsRef.current.delete(messageId)) {
        setChatUnreadCount(unreadChatMessageIdsRef.current.size)
      }
      setChatMessages((prev) => prev.filter((msg) => msg.id !== messageId))
      return true
    } catch (err) {
      setChatError(err?.message || 'Не удалось удалить сообщение')
      throw err
    }
  }, [session.roomId, myPeerId])

  const [audioEnabled, setAudioEnabledState] = useState(() => Boolean(initialAudioTrack))
  const [videoEnabled, setVideoEnabledState] = useState(() => Boolean(initialVideoTrack))
  const [localVideoTrack, setLocalVideoTrack] = useState(initialVideoTrack)
  const [localAudioTrack, setLocalAudioTrack] = useState(initialAudioTrack)
  const [screenEnabled, setScreenEnabled] = useState(false)
  const [localScreenTrack, setLocalScreenTrack] = useState(null)
  const screenEnabledRef = useRef(false)
  // ref-зеркала: обработчики читают актуальное значение без stale-замыканий
  const audioEnabledRef = useRef(Boolean(initialAudioTrack))
  const videoEnabledRef = useRef(Boolean(initialVideoTrack))

  const [deepFilterEnabled, setDeepFilterEnabledState] = useState(() => {
    return session.deepFilterEnabled ?? getSavedDeepFilterEnabled()
  })
  const deepFilterEnabledRef = useRef(deepFilterEnabled)
  const setDeepFilterEnabled = (v) => {
    deepFilterEnabledRef.current = v
    setDeepFilterEnabledState(v)
  }

  const [attenuationDb, setAttenuationDbState] = useState(() => getSavedAttenuationDb())
  const attenuationDbRef = useRef(attenuationDb)

  const [selectedDevices, setSelectedDevices] = useState({
    micId: session.devices?.micId || '',
    cameraId: session.devices?.cameraId || '',
  })
  const selectedDevicesRef = useRef(selectedDevices)
  useEffect(() => { selectedDevicesRef.current = selectedDevices }, [selectedDevices])

  const pipelineRef = useRef(null)
  const pipelineSeqRef = useRef(0)

  const ensureAudioPipeline = useCallback(async (rawTrack) => {
    if (!rawTrack) return null
    const seq = ++pipelineSeqRef.current
    if (
      pipelineRef.current &&
      pipelineRef.current.rawTrack === rawTrack &&
      pipelineRef.current.track?.readyState === 'live'
    ) {
      return pipelineRef.current
    }
    if (pipelineRef.current) {
      pipelineRef.current.cleanup()
      pipelineRef.current = null
    }
    const pipeline = await createDeepFilterPipeline(rawTrack, {
      enabled: deepFilterEnabledRef.current,
      speechAttenuationDb: attenuationDbRef.current,
    })
    // Устаревший вызов после cleanup или нового ensureAudioPipeline не должен затереть активный пайплайн
    if (seq !== pipelineSeqRef.current) {
      pipeline?.cleanup?.()
      return null
    }
    pipelineRef.current = pipeline
    return pipeline
  }, [])

  const toggleDeepFilter = useCallback(() => {
    const next = !deepFilterEnabledRef.current
    setDeepFilterEnabled(next)
    setSavedDeepFilterEnabled(next)
    pipelineRef.current?.setEnabled?.(next)
    const rawTrack = r.current.rawAudioTrack
    if (rawTrack?.readyState === 'live' && typeof rawTrack.applyConstraints === 'function') {
      rawTrack.applyConstraints({ noiseSuppression: !next }).catch(() => {})
    }
  }, [])

  const setAttenuationDb = useCallback(async (db) => {
    const num = Number(db)
    attenuationDbRef.current = num
    setAttenuationDbState(num)
    setSavedAttenuationDb(num)
    if (pipelineRef.current?.setLevel) {
      await pipelineRef.current.setLevel(num)
    }
  }, [])

  const setAudioEnabled = (v) => { audioEnabledRef.current = v; setAudioEnabledState(v) }
  const setVideoEnabled = (v) => { videoEnabledRef.current = v; setVideoEnabledState(v) }
  const setScreenEnabledSync = (v) => { screenEnabledRef.current = v; setScreenEnabled(v) }

  // mediasoup-объекты — в ref: их изменения не должны вызывать рендеры
  const r = useRef({
    signaling: null,
    device: null,
    sendTransport: null,
    recvTransport: null,
    recvTransportPromise: null,
    iceServers: [],
    producers: new Map(),       // 'webcam:audio' | 'webcam:video' | 'screen:video' -> Producer
    consumers: new Map(),       // consumerId -> { consumer, peerId, key, paused, producerPaused, userPaused, needsServerPause }
    watchedScreens: new Set(),  // peerId участников, чей экран пользователь сейчас смотрит
    unwatchedScreens: new Set(), // peerId участников, чей экран пользователь явно поставил на паузу
    screenProducers: new Map(), // peerId -> producerId для screen:video
    consumeScreen: null,
    pendingCloseProducers: new Set(), // отложенные closeProducer во время reconnecting
    resumeAttempts: 0,          // счётчик попыток ICE restart до полной пересборки
    extraLocalTracks: new Set(),
    rawAudioTrack: initialAudioTrack,
    audioTogglePromise: null,
    audioChangePromise: null,
    videoTogglePromise: null,
    videoChangePromise: null,
    // Активные треки, которые прямо сейчас меняет replaceTrack смены устройства
    replacingTracks: { audio: null, video: null },
    // Живые локальные треки переживают обрыв сети и перепубликуются на новый транспорт
    activeTracks: {
      audio: initialAudioTrack,
      video: initialVideoTrack,
    },
  })

  const stopScreenShare = useCallback(async () => {
    const refs = r.current
    const producer = refs.producers.get('screen:video')
    refs.producers.delete('screen:video')
    screenEnabledRef.current = false
    setScreenEnabled(false)
    setLocalScreenTrack(null)
    if (!producer) return
    const producerId = producer.id
    producer.track?.stop()
    if (!producer.closed) producer.close()
    if (phaseRef.current !== 'joined' || refs.signaling?.status !== 'open') {
      refs.pendingCloseProducers.add(producerId)
      return
    }
    try {
      await refs.signaling.request('closeProducer', { producerId })
    } catch {
      // Если сокет оборвался прямо во время отправки — дожмём после реконнекта
      refs.pendingCloseProducers.add(producerId)
    }
  }, [])

  const rawAudioEndedRef = useRef(null)

  const detachRawAudioListener = useCallback((track = r.current.rawAudioTrack) => {
    const fn = rawAudioEndedRef.current
    if (track && fn) {
      track.removeEventListener?.('ended', fn)
    }
    rawAudioEndedRef.current = null
  }, [])

  const cleanupAudioState = useCallback((expectedProducer = null) => {
    const refs = r.current
    const producer = refs.producers.get('webcam:audio')
    if (expectedProducer && producer !== expectedProducer) {
      if (!expectedProducer.closed) expectedProducer.close()
      return
    }
    if (producer) {
      refs.producers.delete('webcam:audio')
      if (!producer.closed) producer.close()
      if (phaseRef.current === 'reconnecting' || refs.signaling?.status !== 'open') {
        refs.pendingCloseProducers.add(producer.id)
      } else {
        refs.signaling?.request('closeProducer', { producerId: producer.id }).catch(() => {
          refs.pendingCloseProducers.add(producer.id)
        })
      }
    }
    detachRawAudioListener(refs.rawAudioTrack)
    audioEnabledRef.current = false
    setAudioEnabledState(false)
    pipelineSeqRef.current += 1
    pipelineRef.current?.cleanup?.()
    pipelineRef.current = null
    if (refs.rawAudioTrack) {
      refs.extraLocalTracks.delete(refs.rawAudioTrack)
      refs.rawAudioTrack.stop()
      refs.rawAudioTrack = null
    }
    if (refs.activeTracks.audio) {
      refs.extraLocalTracks.delete(refs.activeTracks.audio)
      refs.activeTracks.audio = null
    }
    setLocalAudioTrack(null)
  }, [detachRawAudioListener])

  const setRawAudioTrack = useCallback((nextTrack) => {
    const refs = r.current
    const prevTrack = refs.rawAudioTrack
    if (!nextTrack) {
      if (prevTrack) detachRawAudioListener(prevTrack)
      refs.rawAudioTrack = null
      return
    }
    if (prevTrack === nextTrack && rawAudioEndedRef.current) {
      return
    }
    if (prevTrack) detachRawAudioListener(prevTrack)
    refs.rawAudioTrack = nextTrack
    if (nextTrack.readyState === 'ended') return
    const onEnded = () => {
      // обработчик на rawAudioTrack нужен при активном DeepFilterNet, т.к. stop() на processedTrack не шлёт ended
      if (r.current.rawAudioTrack !== nextTrack) return
      console.warn('[producer] webcam:audio: микрофон отключился')
      cleanupAudioState()
    }
    rawAudioEndedRef.current = onEnded
    nextTrack.addEventListener?.('ended', onEnded)
  }, [cleanupAudioState, detachRawAudioListener])

  const cleanupVideoState = useCallback((expectedProducer = null) => {
    const refs = r.current
    const producer = refs.producers.get('webcam:video')
    if (expectedProducer && producer !== expectedProducer) {
      if (!expectedProducer.closed) expectedProducer.close()
      return
    }
    if (producer) {
      refs.producers.delete('webcam:video')
      if (!producer.closed) producer.close()
      if (phaseRef.current === 'reconnecting' || refs.signaling?.status !== 'open') {
        refs.pendingCloseProducers.add(producer.id)
      } else {
        refs.signaling?.request('closeProducer', { producerId: producer.id }).catch(() => {
          refs.pendingCloseProducers.add(producer.id)
        })
      }
    }
    videoEnabledRef.current = false
    setVideoEnabledState(false)
    if (refs.activeTracks.video) {
      refs.extraLocalTracks.delete(refs.activeTracks.video)
      refs.activeTracks.video.stop()
      refs.activeTracks.video = null
    }
    setLocalVideoTrack(null)
  }, [])

  const watchProducer = useCallback((producer, key) => {
    r.current.producers.set(key, producer)
    producer.on('trackended', () => {
      console.warn(`[producer] ${key}: трек закончился (устройство отключилось?)`)
      const refs = r.current
      if (refs.producers.get(key) !== producer) {
        if (!producer.closed) producer.close()
        return
      }
      if (key === 'screen:video') {
        // пользователь нажал «Остановить показ» в браузерном диалоге
        stopScreenShare()
        return
      }
      if (key === 'webcam:audio') {
        cleanupAudioState(producer)
        return
      }
      if (key === 'webcam:video') {
        cleanupVideoState(producer)
        return
      }
      refs.producers.delete(key)
      if (!producer.closed) producer.close()
      refs.signaling?.request('closeProducer', { producerId: producer.id }).catch(() => {})
    })
  }, [stopScreenShare, cleanupAudioState, cleanupVideoState])

  // --- контролы (вызываются из RoomView) ---

  const changeAudioDevice = useCallback((deviceId) => {
    const refs = r.current
    const signaling = refs.signaling
    const prevChange = refs.audioChangePromise
    const task = (async () => {
      if (prevChange) await prevChange.catch(() => {})
      if (refs.audioTogglePromise) {
        await refs.audioTogglePromise
      }
      if (refs.signaling !== signaling) return
      const initialRawTrack = refs.rawAudioTrack
      if (!initialRawTrack) {
        setSelectedDevices((prev) => ({ ...prev, micId: deviceId }))
        return
      }

      let newRawTrack = null
      let oldRawTrack = null
      try {
        const constraints = {
          audio: {
            echoCancellation: true,
            noiseSuppression: !deepFilterEnabledRef.current,
            autoGainControl: true,
            ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
          },
        }
        const stream = await navigator.mediaDevices.getUserMedia(constraints)
        if (
          refs.signaling !== signaling ||
          refs.rawAudioTrack !== initialRawTrack ||
          initialRawTrack.readyState === 'ended'
        ) {
          stream.getTracks().forEach((t) => t.stop())
          if (
            refs.signaling === signaling &&
            refs.rawAudioTrack === initialRawTrack &&
            initialRawTrack.readyState === 'ended'
          ) {
            cleanupAudioState()
          }
          return
        }
        newRawTrack = stream.getAudioTracks()[0]
        if (!newRawTrack) throw new Error('Микрофон не найден')

        oldRawTrack = refs.rawAudioTrack
        refs.extraLocalTracks.add(newRawTrack)
        setRawAudioTrack(newRawTrack)

        const pipeline = await ensureAudioPipeline(newRawTrack)
        if (!pipeline) {
          refs.extraLocalTracks.delete(newRawTrack)
          newRawTrack.stop()
          if (oldRawTrack && oldRawTrack !== newRawTrack) {
            refs.extraLocalTracks.delete(oldRawTrack)
            oldRawTrack.stop()
          }
          if (refs.rawAudioTrack === newRawTrack) cleanupAudioState()
          return
        }
        const trackToProduce = pipeline.track || newRawTrack
        if (newRawTrack.readyState === 'ended' || trackToProduce.readyState === 'ended') {
          refs.extraLocalTracks.delete(newRawTrack)
          newRawTrack.stop()
          if (pipelineRef.current === pipeline) {
            pipelineSeqRef.current += 1
            pipeline.cleanup?.()
            pipelineRef.current = null
          }
          if (oldRawTrack && oldRawTrack !== newRawTrack) {
            refs.extraLocalTracks.delete(oldRawTrack)
            oldRawTrack.stop()
          }
          if (refs.rawAudioTrack === newRawTrack) {
            cleanupAudioState()
          }
          return
        }

        trackToProduce.enabled = audioEnabledRef.current
        newRawTrack.enabled = audioEnabledRef.current
        refs.activeTracks.audio = trackToProduce
        setLocalAudioTrack(trackToProduce)

        let targetProducer = refs.producers.get('webcam:audio')
        refs.replacingTracks.audio = trackToProduce
        try {
          let sameProdRetries = 0
          while (targetProducer && !targetProducer.closed) {
            const usedProducer = targetProducer
            try {
              await usedProducer.replaceTrack({ track: trackToProduce })
            } catch (err) {
              if (refs.signaling !== signaling) break
              const nextProducer = refs.producers.get('webcam:audio')
              if (usedProducer.closed) {
                if (refs.rawAudioTrack !== newRawTrack || !audioEnabledRef.current) {
                  break
                }
                if (nextProducer && nextProducer !== usedProducer && !nextProducer.closed) {
                  sameProdRetries = 0
                  targetProducer = nextProducer
                  continue
                }
                // старый продюсер закрыт полным re-join до создания нового — допубликует joinAndPublish
                break
              }
              throw err
            }
            if (refs.signaling !== signaling) break
            const latestProducer = refs.producers.get('webcam:audio')
            if (latestProducer && !latestProducer.closed) {
              if (latestProducer !== usedProducer) {
                sameProdRetries = 0
                targetProducer = latestProducer
                continue
              }
              if (usedProducer.track && usedProducer.track !== trackToProduce && sameProdRetries < 2) {
                sameProdRetries += 1
                targetProducer = latestProducer
                continue
              }
            }
            break
          }
        } finally {
          if (refs.replacingTracks.audio === trackToProduce) refs.replacingTracks.audio = null
        }

        if (refs.signaling !== signaling || refs.rawAudioTrack !== newRawTrack || !audioEnabledRef.current) {
          refs.extraLocalTracks.delete(newRawTrack)
          newRawTrack.stop()
          if (pipelineRef.current === pipeline) {
            pipelineSeqRef.current += 1
            pipeline.cleanup?.()
            pipelineRef.current = null
          }
          if (oldRawTrack && oldRawTrack !== newRawTrack) {
            refs.extraLocalTracks.delete(oldRawTrack)
            oldRawTrack.stop()
          }
          return
        }
        if (newRawTrack.readyState === 'ended' || trackToProduce.readyState === 'ended') {
          refs.extraLocalTracks.delete(newRawTrack)
          newRawTrack.stop()
          if (pipelineRef.current === pipeline) {
            pipelineSeqRef.current += 1
            pipeline.cleanup?.()
            pipelineRef.current = null
          }
          if (oldRawTrack && oldRawTrack !== newRawTrack) {
            refs.extraLocalTracks.delete(oldRawTrack)
            oldRawTrack.stop()
          }
          if (refs.rawAudioTrack === newRawTrack) cleanupAudioState()
          return
        }

        // синхронизируем enabled после replaceTrack на случай конкурентного toggleAudio
        trackToProduce.enabled = audioEnabledRef.current
        newRawTrack.enabled = audioEnabledRef.current

        const activeProducer = refs.producers.get('webcam:audio')
        if (
          audioEnabledRef.current &&
          (!activeProducer || activeProducer.closed) &&
          phaseRef.current === 'joined' &&
          refs.sendTransport &&
          !refs.sendTransport.closed
        ) {
          // joinAndPublish завершился, пока менялся пайплайн — допубликуем актуальный трек
          const transport = refs.sendTransport
          const isStale = () =>
            r.current.signaling !== signaling ||
            r.current.sendTransport !== transport ||
            r.current.rawAudioTrack !== newRawTrack ||
            !audioEnabledRef.current ||
            newRawTrack.readyState === 'ended' ||
            trackToProduce.readyState === 'ended'
          try {
            const p = await produceWithTimeout(
              transport,
              { track: trackToProduce, stopTracks: false, appData: { source: 'webcam' } },
              'публикация аудио',
              () => r.current.signaling,
              isStale,
            )
            if (isStale()) {
              if (!p.closed) p.close()
              r.current.signaling?.request('closeProducer', { producerId: p.id }).catch(() => {})
              if (refs.rawAudioTrack === newRawTrack) cleanupAudioState()
              return
            }
            watchProducer(p, 'webcam:audio')
          } catch (prodErr) {
            if (refs.signaling !== signaling || !audioEnabledRef.current || refs.rawAudioTrack !== newRawTrack) {
              refs.extraLocalTracks.delete(newRawTrack)
              newRawTrack.stop()
              if (pipelineRef.current === pipeline) {
                pipelineSeqRef.current += 1
                pipeline.cleanup?.()
                pipelineRef.current = null
              }
              if (oldRawTrack && oldRawTrack !== newRawTrack) {
                refs.extraLocalTracks.delete(oldRawTrack)
                oldRawTrack.stop()
              }
              return
            }
            throw prodErr
          }
        }

        setSelectedDevices((prev) => ({ ...prev, micId: deviceId }))
        if (oldRawTrack && oldRawTrack !== newRawTrack) {
          refs.extraLocalTracks.delete(oldRawTrack)
          oldRawTrack.stop()
        }
      } catch (err) {
        if (newRawTrack) {
          refs.extraLocalTracks.delete(newRawTrack)
          newRawTrack.stop()
          if (pipelineRef.current?.rawTrack === newRawTrack) {
            pipelineSeqRef.current += 1
            pipelineRef.current.cleanup?.()
            pipelineRef.current = null
          }
          if (oldRawTrack && oldRawTrack !== newRawTrack) {
            refs.extraLocalTracks.delete(oldRawTrack)
            oldRawTrack.stop()
          }
          if (refs.rawAudioTrack === newRawTrack) cleanupAudioState()
        }
        console.error('[useRoom] Ошибка смены микрофона:', err)
        throw err
      }
    })()
    refs.audioChangePromise = task
    return task.finally(() => {
      if (refs.audioChangePromise === task) refs.audioChangePromise = null
    })
  }, [ensureAudioPipeline, setRawAudioTrack, cleanupAudioState, watchProducer])

  const changeVideoDevice = useCallback((deviceId) => {
    const refs = r.current
    const signaling = refs.signaling
    const prevChange = refs.videoChangePromise
    const task = (async () => {
      if (prevChange) await prevChange.catch(() => {})
      if (refs.videoTogglePromise) await refs.videoTogglePromise
      if (refs.signaling !== signaling) return

      const initialVideoTrack = refs.activeTracks.video
      if (!initialVideoTrack) {
        setSelectedDevices((prev) => ({ ...prev, cameraId: deviceId }))
        return
      }

      let newTrack = null
      try {
        const constraints = {
          video: deviceId ? { deviceId: { exact: deviceId } } : true,
        }
        const stream = await navigator.mediaDevices.getUserMedia(constraints)
        if (
          refs.signaling !== signaling ||
          refs.activeTracks.video !== initialVideoTrack ||
          initialVideoTrack.readyState === 'ended'
        ) {
          stream.getTracks().forEach((t) => t.stop())
          if (
            refs.signaling === signaling &&
            refs.activeTracks.video === initialVideoTrack &&
            initialVideoTrack.readyState === 'ended'
          ) {
            cleanupVideoState()
          }
          return
        }
        newTrack = stream.getVideoTracks()[0]
        if (!newTrack) throw new Error('Камера не найдена')
        if (newTrack.readyState === 'ended') {
          newTrack.stop()
          throw new Error('Камера отключена')
        }

        newTrack.enabled = videoEnabledRef.current
        refs.extraLocalTracks.add(newTrack)

        let targetProducer = refs.producers.get('webcam:video')
        refs.replacingTracks.video = newTrack
        try {
          let sameProdRetries = 0
          while (targetProducer && !targetProducer.closed) {
            const usedProducer = targetProducer
            try {
              await usedProducer.replaceTrack({ track: newTrack })
            } catch (err) {
              if (refs.signaling !== signaling) {
                refs.extraLocalTracks.delete(newTrack)
                newTrack.stop()
                return
              }
              const nextProducer = refs.producers.get('webcam:video')
              if (usedProducer.closed) {
                if (refs.activeTracks.video !== initialVideoTrack || !videoEnabledRef.current) {
                  break
                }
                if (nextProducer && nextProducer !== usedProducer && !nextProducer.closed) {
                  sameProdRetries = 0
                  targetProducer = nextProducer
                  continue
                }
                if (
                  newTrack.readyState === 'live' &&
                  refs.activeTracks.video === initialVideoTrack &&
                  initialVideoTrack.readyState === 'live'
                ) {
                  // старый продюсер закрыт полным re-join до создания нового — допубликует joinAndPublish
                  break
                }
              }
              throw err
            }
            if (refs.signaling !== signaling) {
              refs.extraLocalTracks.delete(newTrack)
              newTrack.stop()
              return
            }
            if (newTrack.readyState === 'ended') {
              refs.extraLocalTracks.delete(newTrack)
              newTrack.stop()
              if (initialVideoTrack.readyState === 'live') {
                const rollbackProducer = refs.producers.get('webcam:video')
                if (rollbackProducer && !rollbackProducer.closed) {
                  try {
                    await rollbackProducer.replaceTrack({ track: initialVideoTrack })
                  } catch {
                    // откат трека не удался — сбрасываем рассинхронизированный продюсер
                    cleanupVideoState(rollbackProducer)
                  }
                }
              } else {
                cleanupVideoState(refs.producers.get('webcam:video') || usedProducer)
              }
              throw new Error('Камера отключена')
            }
            const latestProducer = refs.producers.get('webcam:video')
            if (latestProducer && !latestProducer.closed) {
              if (latestProducer !== usedProducer) {
                sameProdRetries = 0
                targetProducer = latestProducer
                continue
              }
              if (usedProducer.track && usedProducer.track !== newTrack && sameProdRetries < 2) {
                sameProdRetries += 1
                targetProducer = latestProducer
                continue
              }
            }
            break
          }
        } finally {
          if (refs.replacingTracks.video === newTrack) refs.replacingTracks.video = null
        }

        if (refs.activeTracks.video !== initialVideoTrack || !videoEnabledRef.current) {
          refs.extraLocalTracks.delete(newTrack)
          newTrack.stop()
          return
        }
        // синхронизируем enabled после replaceTrack на случай конкурентного toggleVideo
        newTrack.enabled = videoEnabledRef.current
        const activeProducer = refs.producers.get('webcam:video')
        if (
          videoEnabledRef.current &&
          (!activeProducer || activeProducer.closed) &&
          phaseRef.current === 'joined' &&
          refs.sendTransport &&
          !refs.sendTransport.closed
        ) {
          const transport = refs.sendTransport
          const isStale = () =>
            r.current.signaling !== signaling ||
            r.current.sendTransport !== transport ||
            r.current.activeTracks.video !== initialVideoTrack ||
            !videoEnabledRef.current ||
            newTrack.readyState === 'ended'
          try {
            const p = await produceWithTimeout(
              transport,
              { track: newTrack, stopTracks: false, appData: { source: 'webcam' } },
              'публикация видео',
              () => r.current.signaling,
              isStale,
            )
            if (isStale()) {
              if (!p.closed) p.close()
              r.current.signaling?.request('closeProducer', { producerId: p.id }).catch(() => {})
              refs.extraLocalTracks.delete(newTrack)
              newTrack.stop()
              return
            }
            watchProducer(p, 'webcam:video')
          } catch (prodErr) {
            if (refs.signaling !== signaling || !videoEnabledRef.current || refs.activeTracks.video !== initialVideoTrack) {
              refs.extraLocalTracks.delete(newTrack)
              newTrack.stop()
              return
            }
            throw prodErr
          }
        }

        refs.activeTracks.video = newTrack
        setLocalVideoTrack(newTrack)
        setSelectedDevices((prev) => ({ ...prev, cameraId: deviceId }))
        if (initialVideoTrack && initialVideoTrack !== newTrack) {
          refs.extraLocalTracks.delete(initialVideoTrack)
          initialVideoTrack.stop()
        }
      } catch (err) {
        if (newTrack) {
          refs.extraLocalTracks.delete(newTrack)
          newTrack.stop()
        }
        console.error('[useRoom] Ошибка смены камеры:', err)
        throw err
      }
    })()
    refs.videoChangePromise = task
    return task.finally(() => {
      if (refs.videoChangePromise === task) refs.videoChangePromise = null
    })
  }, [cleanupVideoState, watchProducer])

  async function toggleAudio() {
    const refs = r.current
    if (!refs.signaling) return
    if (refs.audioTogglePromise) return refs.audioTogglePromise
    if (audioEnabledRef.current || refs.producers.has('webcam:audio') || refs.rawAudioTrack) {
      cleanupAudioState()
      return
    }
    if (phaseRef.current === 'reconnecting') return
    const signaling = refs.signaling
    const changePromise = refs.audioChangePromise
    const task = (async () => {
      try {
        if (changePromise) {
          // дожидаемся снимка audioChangePromise без цикла, чтобы не заблокироваться со следующим changeAudioDevice
          await changePromise.catch(() => {})
          if (refs.signaling !== signaling || phaseRef.current !== 'joined' || audioEnabledRef.current) return
        }
        const micId = selectedDevicesRef.current.micId
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: !deepFilterEnabledRef.current,
            autoGainControl: true,
            ...(micId ? { deviceId: { ideal: micId } } : {}),
          },
        })
        if (refs.signaling !== signaling) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        const rawTrack = stream.getAudioTracks()[0]
        if (!rawTrack) throw new Error('Микрофон не найден')
        refs.extraLocalTracks.add(rawTrack)
        setRawAudioTrack(rawTrack)

        let trackToProduce = rawTrack
        let createdPipeline = null
        try {
          const pipeline = await ensureAudioPipeline(rawTrack)
          if (!pipeline) {
            refs.extraLocalTracks.delete(rawTrack)
            rawTrack.stop()
            if (refs.rawAudioTrack === rawTrack) setRawAudioTrack(null)
            return
          }
          createdPipeline = pipeline
          if (pipeline.track) {
            trackToProduce = pipeline.track
          }
        } catch (e) {
          console.warn('[useRoom] ошибка создания DeepFilterNet пайплайна:', e)
        }
        if (
          refs.signaling !== signaling ||
          rawTrack.readyState === 'ended' ||
          trackToProduce.readyState === 'ended'
        ) {
          refs.extraLocalTracks.delete(rawTrack)
          rawTrack.stop()
          if (refs.rawAudioTrack === rawTrack) setRawAudioTrack(null)
          if (createdPipeline && pipelineRef.current === createdPipeline) {
            pipelineSeqRef.current += 1
            pipelineRef.current.cleanup?.()
            pipelineRef.current = null
          }
          return
        }

        try {
          const transport = refs.sendTransport
          if (!transport || transport.closed) throw new Error('Транспорт отправки недоступен')
          const isAudioStale = () =>
            r.current.sendTransport !== transport ||
            r.current.rawAudioTrack !== rawTrack ||
            rawTrack.readyState === 'ended' ||
            trackToProduce.readyState === 'ended'
          const p = await produceWithTimeout(
            transport,
            { track: trackToProduce, stopTracks: false, appData: { source: 'webcam' } },
            'публикация аудио',
            () => r.current.signaling,
            isAudioStale,
          )
          if (isAudioStale()) {
            if (!p.closed) p.close()
            r.current.signaling?.request('closeProducer', { producerId: p.id }).catch(() => {})
            throw new Error('публикация аудио: трек остановлен')
          }
          watchProducer(p, 'webcam:audio')
          const usedMicId = rawTrack.getSettings?.()?.deviceId
          if (usedMicId) {
            setSelectedDevices((prev) => (prev.micId ? prev : { ...prev, micId: usedMicId }))
          }
          refs.activeTracks.audio = trackToProduce
          setLocalAudioTrack(trackToProduce)
          setAudioEnabled(true)
        } catch (e) {
          refs.extraLocalTracks.delete(rawTrack)
          rawTrack.stop()
          if (refs.rawAudioTrack === rawTrack) setRawAudioTrack(null)
          if (createdPipeline && pipelineRef.current === createdPipeline) {
            pipelineSeqRef.current += 1
            pipelineRef.current.cleanup?.()
            pipelineRef.current = null
          }
          throw e
        }
      } catch (e) {
        console.error('[toggleAudio]', e.message)
      }
    })()
    refs.audioTogglePromise = task
    try {
      await task
    } finally {
      if (refs.audioTogglePromise === task) refs.audioTogglePromise = null
    }
  }

  async function toggleVideo() {
    const refs = r.current
    if (!refs.signaling) return
    if (refs.videoTogglePromise) return refs.videoTogglePromise
    if (videoEnabledRef.current || refs.producers.has('webcam:video') || refs.activeTracks.video) {
      cleanupVideoState()
      return
    }
    if (phaseRef.current === 'reconnecting') return
    const signaling = refs.signaling
    const changePromise = refs.videoChangePromise
    const task = (async () => {
      try {
        if (changePromise) {
          // дожидаемся снимка videoChangePromise без цикла, чтобы не заблокироваться со следующим changeVideoDevice
          await changePromise.catch(() => {})
          if (refs.signaling !== signaling || phaseRef.current !== 'joined' || videoEnabledRef.current) return
        }
        const cameraId = selectedDevicesRef.current.cameraId
        const stream = await navigator.mediaDevices.getUserMedia({
          video: cameraId ? { deviceId: { ideal: cameraId } } : true,
        })
        if (refs.signaling !== signaling) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        const track = stream.getVideoTracks()[0]
        if (!track) throw new Error('Камера не найдена')
        try {
          const transport = refs.sendTransport
          if (!transport || transport.closed) throw new Error('Транспорт отправки недоступен')
          const isVideoStale = () =>
            r.current.sendTransport !== transport ||
            track.readyState === 'ended'
          if (isVideoStale()) throw new Error('публикация видео: трек остановлен')
          const p = await produceWithTimeout(
            transport,
            { track, stopTracks: false, appData: { source: 'webcam' } },
            'публикация видео',
            () => r.current.signaling,
            isVideoStale,
          )
          if (isVideoStale()) {
            if (!p.closed) p.close()
            r.current.signaling?.request('closeProducer', { producerId: p.id }).catch(() => {})
            throw new Error('публикация видео: трек остановлен')
          }
          watchProducer(p, 'webcam:video')
          refs.extraLocalTracks.add(track)
          const usedCamId = track.getSettings?.()?.deviceId
          if (usedCamId) {
            setSelectedDevices((prev) => (prev.cameraId ? prev : { ...prev, cameraId: usedCamId }))
          }
          refs.activeTracks.video = track
          setLocalVideoTrack(track)
          setVideoEnabled(true)
        } catch (e) {
          track.stop()
          throw e
        }
      } catch (e) {
        console.error('[toggleVideo]', e.message)
      }
    })()
    refs.videoTogglePromise = task
    try {
      await task
    } finally {
      if (refs.videoTogglePromise === task) refs.videoTogglePromise = null
    }
  }

  async function toggleScreenShare() {
    const refs = r.current
    if (!refs.signaling || !refs.sendTransport) return
    if (screenEnabledRef.current) {
      await stopScreenShare()
      return
    }
    if (phaseRef.current === 'reconnecting') return
    if (!isScreenShareSupported()) {
      console.warn('[toggleScreenShare] демонстрация экрана не поддерживается на этом устройстве')
      return
    }
    try {
      const signaling = refs.signaling
      const stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
      if (refs.signaling !== signaling) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const track = stream.getVideoTracks()[0]
      if (!track) throw new Error('Трек экрана не получен')
      const transport = refs.sendTransport
      if (!transport || transport.closed) {
        track.stop()
        return
      }
      try {
        const p = await produceWithTimeout(
          transport,
          { track, appData: { source: 'screen' } },
          'демонстрация экрана',
          () => r.current.signaling,
          () => r.current.sendTransport !== transport,
        )
        watchProducer(p, 'screen:video')
        setScreenEnabledSync(true)
        setLocalScreenTrack(track)
      } catch (e) {
        track.stop()
        throw e
      }
    } catch (e) {
      if (e.name !== 'NotAllowedError') {
        console.error('[toggleScreenShare]', e.message)
      }
    }
  }

  const watchScreen = useCallback(async (peerId) => {
    const refs = r.current
    const producerId = refs.screenProducers.get(peerId)
    if (!producerId || !refs.signaling) return
    refs.unwatchedScreens.delete(peerId)
    refs.watchedScreens.add(peerId)
    setWatchedScreens(new Set(refs.watchedScreens))

    const offline = phaseRef.current !== 'joined' || refs.signaling.status !== 'open'
    const entry = [...refs.consumers.values()].find(
      (c) => c.peerId === peerId && c.key === 'screen:video' && c.consumer.producerId === producerId,
    )
    if (!entry) {
      await refs.consumeScreen?.(peerId, producerId)
      return
    }

    entry.userPaused = false
    entry.needsServerPause = false
    if (entry.producerPaused || offline) return
    entry.paused = false
    entry.consumer.resume()
    try {
      await refs.signaling.request('resumeConsumer', { consumerId: entry.consumer.id })
      if (
        refs.consumers.get(entry.consumer.id) === entry &&
        refs.watchedScreens.has(peerId) &&
        !entry.producerPaused &&
        !entry.userPaused
      ) {
        setRemotePeers((prev) =>
          prev.map((p) =>
            p.id === peerId ? { ...p, tracks: { ...p.tracks, 'screen:video': entry.consumer.track } } : p,
          ),
        )
      }
    } catch (e) {
      if (refs.consumers.get(entry.consumer.id) === entry) {
        const lostConnection = phaseRef.current !== 'joined' || refs.signaling?.status !== 'open'
        entry.paused = true
        entry.consumer.pause()
        if (!lostConnection) {
          entry.userPaused = true
          if (refs.watchedScreens.delete(peerId)) {
            setWatchedScreens(new Set(refs.watchedScreens))
          }
        }
        setRemotePeers((prev) =>
          prev.map((p) =>
            p.id === peerId ? { ...p, tracks: { ...p.tracks, 'screen:video': null } } : p,
          ),
        )
      }
      console.warn('[watchScreen] не удалось возобновить стрим:', e.message)
    }
  }, [])

  const unwatchScreen = useCallback(async (peerId) => {
    const refs = r.current
    refs.unwatchedScreens.add(peerId)
    if (refs.watchedScreens.delete(peerId)) {
      setWatchedScreens(new Set(refs.watchedScreens))
    }
    setRemotePeers((prev) =>
      prev.map((p) =>
        p.id === peerId ? { ...p, tracks: { ...p.tracks, 'screen:video': null } } : p,
      ),
    )
    const entry = [...refs.consumers.values()].find(
      (c) => c.peerId === peerId && c.key === 'screen:video',
    )
    if (!entry) return
    entry.userPaused = true
    if (!entry.paused) {
      entry.paused = true
      entry.consumer.pause()
    }
    try {
      await refs.signaling?.request('pauseConsumer', { consumerId: entry.consumer.id })
      if (refs.consumers.get(entry.consumer.id) === entry) {
        entry.needsServerPause = false
      }
    } catch {
      if (refs.consumers.get(entry.consumer.id) === entry && entry.userPaused) {
        entry.needsServerPause = true
      }
    }
  }, [])

  useEffect(() => {
    let disposed = false
    const refs = r.current
    const peerId = myPeerId
    chatMessageIdsRef.current = new Set()
    deletedChatMessageIdsRef.current = new Set()
    unreadChatMessageIdsRef.current = new Set()
    chatSyncTokenRef.current += 1
    chatClosedRef.current = false
    setChatMessages([])
    setChatUnreadCount(0)
    setChatError(null)
    setChatClosed(false)
    if (!session.audioEnabled) {
      session.stream?.getAudioTracks().forEach((t) => t.stop())
    }
    if (!session.videoEnabled) {
      session.stream?.getVideoTracks().forEach((t) => t.stop())
    }
    if (refs.rawAudioTrack) setRawAudioTrack(refs.rawAudioTrack)

    // Отложенные producers (пришли до инициализации Device) и защита от дубля consume
    const pendingProducerIds = new Map()
    const triedProducerIds = new Set()

    // joinSeq отсекает устаревшие попытки входа при быстрых переподключениях
    let joinSeq = 0
    let joinRetryTimer = 0
    let joinAttempt = 0
    let lastServerError = null

    function syncWatchedScreens() {
      setWatchedScreens(new Set(refs.watchedScreens))
    }

    function addPeer(peerId_, displayName) {
      setRemotePeers((prev) =>
        prev.some((p) => p.id === peerId_)
          ? prev
          : [...prev, { id: peerId_, displayName, tracks: {}, detached: false, screenProducerId: null }],
      )
    }

    function removePeer(peerId_) {
      for (const [id, entry] of [...refs.consumers]) {
        if (entry.peerId === peerId_) removeConsumerTrack(id)
      }
      for (const [prodId, info] of pendingProducerIds) {
        if (info.peerId === peerId_) pendingProducerIds.delete(prodId)
      }
      refs.screenProducers.delete(peerId_)
      refs.unwatchedScreens.delete(peerId_)
      if (refs.watchedScreens.delete(peerId_)) syncWatchedScreens()
      setRemotePeers((prev) => prev.filter((p) => p.id !== peerId_))
    }

    function removeConsumerTrack(consumerId) {
      const entry = refs.consumers.get(consumerId)
      if (!entry) return
      refs.consumers.delete(consumerId)
      entry.consumer.close()
      setRemotePeers((prev) =>
        prev.map((p) =>
          p.id === entry.peerId ? { ...p, tracks: { ...p.tracks, [entry.key]: null } } : p,
        ),
      )
    }

    function closeRecvTransport() {
      refs.recvTransport?.close()
      refs.recvTransport = null
      refs.recvTransportPromise = null
    }

    async function ensureRecvTransport() {
      // два newProducer подряд не должны создать два транспорта
      if (!refs.recvTransportPromise) {
        refs.recvTransportPromise = (async () => {
          const params = await refs.signaling.request('createWebRtcTransport', { direction: 'recv' })
          if (disposed || !refs.device || !refs.signaling) return null
          const transport = refs.device.createRecvTransport({
            ...params,
            iceServers: refs.iceServers,
          })
          transport.on('connect', ({ dtlsParameters }, callback, errback) => {
            refs.signaling
              .request('connectWebRtcTransport', { transportId: transport.id, dtlsParameters })
              .then(callback)
              .catch(errback)
          })
          refs.recvTransport = transport
          watchTransport(transport, 'recv')
          return transport
        })()
        refs.recvTransportPromise.catch(() => {
          refs.recvTransportPromise = null // неудача — следующая попытка создаст заново
        })
      }
      return refs.recvTransportPromise
    }

    async function consumeProducer({ producerId }) {
      const transport = await ensureRecvTransport()
      if (disposed || !transport || transport.closed || !refs.signaling || !refs.device) return
      const data = await refs.signaling.request('consume', {
        transportId: transport.id,
        producerId,
        rtpCapabilities: refs.device.rtpCapabilities,
      })
      if (disposed || transport.closed) return

      // сервер создал consumer на паузе — локальный тоже, иначе потеряем первые кадры
      const consumer = await transport.consume({
        id: data.id,
        producerId: data.producerId,
        kind: data.kind,
        rtpParameters: data.rtpParameters,
        appData: { source: data.source },
      })
      if (disposed || transport.closed) {
        consumer.close()
        return
      }

      const isScreen = data.source === 'screen' && data.kind === 'video'
      if (isScreen && refs.screenProducers.get(data.peerId) !== data.producerId) {
        // продюсер экрана закрыли или заменили, пока consume был в пути
        try { consumer.close() } catch {}
        return
      }
      const userPaused = isScreen && !refs.watchedScreens.has(data.peerId)
      const producerPaused = Boolean(data.producerPaused)
      const initialPaused = producerPaused || userPaused
      if (initialPaused) consumer.pause()

      const key = `${data.source}:${data.kind}` // webcam:audio | webcam:video | screen:video
      const entry = {
        consumer,
        peerId: data.peerId,
        key,
        paused: initialPaused,
        producerPaused,
        userPaused,
        needsServerPause: false,
      }
      refs.consumers.set(consumer.id, entry)
      consumer.on('transportclose', () => removeConsumerTrack(consumer.id))

      if (initialPaused) {
        // если источник на паузе или экран не смотрят — трек в UI не показываем, consumer не резюмим
        setRemotePeers((prev) =>
          prev.map((p) =>
            p.id === data.peerId ? { ...p, tracks: { ...p.tracks, [key]: null } } : p,
          ),
        )
        return
      }

      try {
        await refs.signaling.request('resumeConsumer', { consumerId: consumer.id })
        if (disposed || transport.closed) {
          consumer.close()
          refs.consumers.delete(consumer.id)
          return
        }
        if (!refs.consumers.has(consumer.id)) return
        // Пользователь нажал «Прекратить просмотр», пока resumeConsumer был в пути
        if (isScreen && !refs.watchedScreens.has(data.peerId)) {
          entry.userPaused = true
          entry.paused = true
          consumer.pause()
          refs.signaling.request('pauseConsumer', { consumerId: consumer.id }).catch(() => {
            if (refs.consumers.get(consumer.id) === entry && entry.userPaused) {
              entry.needsServerPause = true
            }
          })
          setRemotePeers((prev) =>
            prev.map((p) =>
              p.id === data.peerId ? { ...p, tracks: { ...p.tracks, [key]: null } } : p,
            ),
          )
          return
        }
        if (!entry.paused) {
          setRemotePeers((prev) =>
            prev.map((p) =>
              p.id === data.peerId ? { ...p, tracks: { ...p.tracks, [key]: consumer.track } } : p,
            ),
          )
        }
      } catch (e) {
        if (disposed || transport.closed) {
          consumer.close()
          refs.consumers.delete(consumer.id)
          return
        }
        if (!refs.consumers.has(consumer.id)) return
        // Оставляем consumer на паузе в refs.consumers и не удаляем triedProducerIds — reconcilePeers резюмит его после реконнекта
        entry.paused = true
        consumer.pause()
        if (isScreen && phaseRef.current === 'joined' && refs.signaling?.status === 'open') {
          entry.userPaused = true
          if (refs.screenProducers.get(data.peerId) === data.producerId && refs.watchedScreens.delete(data.peerId)) {
            syncWatchedScreens()
          }
        }
        console.warn('[consume] не удалось возобновить приём:', e.message)
      }
    }

    function requestConsume(producerId, peerId_ = null) {
      if (!refs.device) {
        if (!pendingProducerIds.has(producerId)) {
          // сохраняем peerId, чтобы removePeer очистил отложенные медиа ушедшего участника
          pendingProducerIds.set(producerId, { peerId: peerId_, isScreen: false })
        }
        return
      }
      if (triedProducerIds.has(producerId)) return
      triedProducerIds.add(producerId)
      consumeProducer({ producerId }).catch((e) => {
        console.error('[consume] не удалось начать приём:', e.message)
        triedProducerIds.delete(producerId) // разрешаем повторную попытку
      })
    }

    refs.consumeScreen = async (peerId_, producerId) => {
      if (!refs.device) {
        pendingProducerIds.set(producerId, { peerId: peerId_, isScreen: true })
        return
      }
      if (phaseRef.current !== 'joined' || refs.signaling?.status !== 'open') {
        if (phaseRef.current === 'connecting') {
          pendingProducerIds.set(producerId, { peerId: peerId_, isScreen: true })
        }
        return
      }
      if (triedProducerIds.has(producerId)) return
      triedProducerIds.add(producerId)
      try {
        await consumeProducer({ producerId })
      } catch (e) {
        triedProducerIds.delete(producerId)
        if (
          phaseRef.current === 'joined' &&
          refs.signaling?.status === 'open' &&
          refs.screenProducers.get(peerId_) === producerId &&
          refs.watchedScreens.delete(peerId_)
        ) {
          syncWatchedScreens()
        }
        console.error('[consume] не удалось начать приём:', e.message)
      }
    }

    // Троттлим полный re-join, чтобы mediaStalled и ICE fail не устроили шторм
    let lastFullRecoveryAt = 0
    function scheduleFullRecovery(reason) {
      if (disposed) return
      const now = Date.now()
      if (now - lastFullRecoveryAt < 10000) return
      lastFullRecoveryAt = now
      console.warn('[room] восстановление полным re-join:', reason)
      runJoin()
    }

    // При обрыве транспорта сначала пробуем ICE restart без пересборки, при неудаче — re-join
    function watchTransport(transport, label) {
      if (typeof transport.restartIce !== 'function') return // старый mediasoup-client
      let recoverTimer = 0
      let recovering = false

      async function recover() {
        if (recovering || transport.closed) return
        recovering = true
        try {
          console.warn(`[transport ${label}] связь потеряна — ICE restart`)
          const { iceParameters } = await refs.signaling.request('restartIce', {
            transportId: transport.id,
          })
          if (transport.closed) return
          await transport.restartIce({ iceParameters })
          // ждём восстановления связи; не дождались — re-join
          const healed = await new Promise((resolve) => {
            const isHealthy = (state = transport.connectionState) =>
              state === 'connected' || state === 'completed'
            if (isHealthy()) { resolve(true); return }
            const done = (v) => {
              clearTimeout(timer)
              transport.off('connectionstatechange', onChange)
              resolve(v)
            }
            const timer = setTimeout(() => done(false), 10000)
            function onChange(state) { if (isHealthy(state)) done(true) }
            transport.on('connectionstatechange', onChange)
          })
          if (!transport.closed && !healed) {
            scheduleFullRecovery(`транспорт ${label} не ожил после ICE restart`)
          }
        } catch (e) {
          if (!transport.closed) {
            scheduleFullRecovery(`ICE restart транспорта ${label} не удался: ${e.message}`)
          }
        } finally {
          recovering = false
        }
      }

      transport.on('connectionstatechange', (state) => {
        if (transport.closed) return
        if (state === 'connected' || state === 'completed') {
          refs.resumeAttempts = 0 // медиа пошло — ICE-рестарты сработали
          clearTimeout(recoverTimer)
          recoverTimer = 0
        } else if (state === 'failed') {
          clearTimeout(recoverTimer)
          recoverTimer = 0
          recover()
        } else if (state === 'disconnected' && !recoverTimer && !recovering) {
          // короткие сбои случаются и без смены сети — даём 5с на самооздоровление
          recoverTimer = setTimeout(() => { recoverTimer = 0; recover() }, 5000)
        }
      })
    }

    // кто-то замьютился / включил камеру — обновляем треки в UI
    function setProducerPaused({ producerId }, paused) {
      const nextProducerPaused = Boolean(paused)
      for (const entry of refs.consumers.values()) {
        if (entry.consumer.producerId !== producerId) continue
        entry.producerPaused = nextProducerPaused
        const nextPaused = entry.producerPaused || entry.userPaused
        if (entry.paused === nextPaused) continue
        entry.paused = nextPaused
        if (nextPaused) {
          entry.consumer.pause()
        } else {
          entry.consumer.resume()
        }
        const track = nextPaused ? null : entry.consumer.track
        setRemotePeers((prev) =>
          prev.map((p) =>
            p.id === entry.peerId ? { ...p, tracks: { ...p.tracks, [entry.key]: track } } : p,
          ),
        )
        if (!nextPaused) {
          // consumer мог быть создан на паузе (источник был выключен) — резюмим
          refs.signaling
            .request('resumeConsumer', { consumerId: entry.consumer.id })
            .catch((e) => {
              if (disposed || refs.consumers.get(entry.consumer.id) !== entry || entry.paused) return
              // Оставляем на паузе, чтобы reconcilePeers повторил resumeConsumer при следующем реконнекте
              entry.paused = true
              entry.consumer.pause()
              setRemotePeers((prev) =>
                prev.map((p) =>
                  p.id === entry.peerId ? { ...p, tracks: { ...p.tracks, [entry.key]: null } } : p,
                ),
              )
              console.warn('[consume] не удалось возобновить приём:', e.message)
            })
        }
      }
    }

    // уведомления сервера

    function clearScreenProducerById(producerId) {
      for (const [pId, prodId] of [...refs.screenProducers]) {
        if (prodId !== producerId) continue
        refs.screenProducers.delete(pId)
        refs.unwatchedScreens.delete(pId)
        if (refs.watchedScreens.delete(pId)) syncWatchedScreens()
        setRemotePeers((prev) =>
          prev.map((p) =>
            p.id === pId
              ? { ...p, screenProducerId: null, tracks: { ...p.tracks, 'screen:video': null } }
              : p,
          ),
        )
      }
    }

    function handleNotification(notification, data) {
      switch (notification) {
        case 'newPeer':
          addPeer(data.peerId, data.displayName)
          break
        case 'peerClosed':
          removePeer(data.peerId)
          break
        case 'peerDetached':
          setRemotePeers((prev) =>
            prev.map((p) => (p.id === data.peerId ? { ...p, detached: true } : p)),
          )
          break
        case 'peerResumed':
          setRemotePeers((prev) =>
            prev.map((p) => (p.id === data.peerId ? { ...p, detached: false } : p)),
          )
          break
        case 'newProducer':
          if (isScreenVideo(data)) {
            const isFirstRemoteScreen = refs.screenProducers.size === 0
            refs.screenProducers.set(data.peerId, data.producerId)
            if (isFirstRemoteScreen && !refs.unwatchedScreens.has(data.peerId)) {
              refs.watchedScreens.add(data.peerId)
              syncWatchedScreens()
            }
            setRemotePeers((prev) =>
              prev.map((p) =>
                p.id === data.peerId
                  ? {
                      ...p,
                      screenProducerId: data.producerId,
                      tracks: { ...p.tracks, 'screen:video': null },
                    }
                  : p,
              ),
            )
            // Первый чужой экран показываем сразу, второй и далее — лениво по кнопке «Смотреть стрим»
            if (refs.watchedScreens.has(data.peerId)) {
              refs.consumeScreen(data.peerId, data.producerId)
            }
          } else {
            requestConsume(data.producerId, data.peerId)
          }
          break
        case 'producerClosed':
          pendingProducerIds.delete(data.producerId)
          for (const [id, entry] of [...refs.consumers]) {
            if (entry.consumer.producerId === data.producerId) removeConsumerTrack(id)
          }
          clearScreenProducerById(data.producerId)
          break
        case 'producerPaused':
          setProducerPaused(data, true)
          break
        case 'producerResumed':
          setProducerPaused(data, false)
          break
        case 'consumerClosed': {
          const closedEntry = refs.consumers.get(data.consumerId)
          removeConsumerTrack(data.consumerId)
          if (closedEntry?.key === 'screen:video') {
            clearScreenProducerById(closedEntry.consumer.producerId)
          }
          break
        }
        case 'error':
          lastServerError = data?.message || 'Ошибка подключения'
          break
        case 'mediaStalled':
          // Signaling жив, но исходящее медиа не доходит до SFU — пересобираем транспорты
          scheduleFullRecovery('сервер не получает наше медиа')
          break
        case 'chatMessage':
          if (data?.id && !deletedChatMessageIdsRef.current.has(data.id)) {
            const isNew = !chatMessageIdsRef.current.has(data.id)
            chatMessageIdsRef.current.add(data.id)
            setChatMessages((prev) => mergeChatMessages(prev, [data]))
            if (isNew && !chatOpenRef.current && data.peer_id !== peerId) {
              unreadChatMessageIdsRef.current.add(data.id)
              setChatUnreadCount(unreadChatMessageIdsRef.current.size)
            }
          }
          break
        case 'chatMessageDeleted':
          if (data?.messageId) {
            deletedChatMessageIdsRef.current.add(data.messageId)
            chatMessageIdsRef.current.add(data.messageId)
            if (unreadChatMessageIdsRef.current.delete(data.messageId)) {
              setChatUnreadCount(unreadChatMessageIdsRef.current.size)
            }
            setChatMessages((prev) => prev.filter((msg) => msg.id !== data.messageId))
          }
          break
        case 'roomClosed':
          handleRoomClosed()
          break
      }
    }

    function handleRoomClosed() {
      if (disposed) return
      clearTimeout(joinRetryTimer)
      chatSyncTokenRef.current += 1
      chatClosedRef.current = true
      setChatClosed(true)
      setChatError(ERROR_TEXT.room_closed)
      refs.signaling?.close()
      refs.sendTransport?.close()
      refs.sendTransport = null
      closeRecvTransport()
      for (const { consumer } of refs.consumers.values()) consumer.close()
      refs.consumers.clear()
      for (const producer of refs.producers.values()) {
        producer.track?.stop?.()
        if (!producer.closed) producer.close()
      }
      refs.producers.clear()
      refs.pendingCloseProducers.clear()
      pipelineSeqRef.current += 1
      pipelineRef.current?.cleanup?.()
      pipelineRef.current = null
      detachRawAudioListener(refs.rawAudioTrack)
      if (refs.rawAudioTrack) {
        refs.rawAudioTrack.stop()
        refs.rawAudioTrack = null
      }
      if (refs.activeTracks.audio) {
        refs.activeTracks.audio.stop()
        refs.activeTracks.audio = null
      }
      if (refs.activeTracks.video) {
        refs.activeTracks.video.stop()
        refs.activeTracks.video = null
      }
      for (const track of refs.extraLocalTracks) track.stop()
      refs.extraLocalTracks.clear()
      setAudioEnabled(false)
      setVideoEnabled(false)
      setScreenEnabledSync(false)
      setLocalAudioTrack(null)
      setLocalVideoTrack(null)
      setLocalScreenTrack(null)
      setError(ERROR_TEXT.room_closed)
      setPhaseSafe('error')
    }

    // Синхронизируем список участников после реконнекта без сброса живых видеоплиток
    function reconcilePeers(incoming) {
      const liveProducers = new Map()
      const producerOwner = new Map()
      const incomingScreens = new Map()
      for (const p of incoming) {
        for (const prod of p.producers ?? []) {
          liveProducers.set(prod.producerId, prod)
          producerOwner.set(prod.producerId, p.id)
          if (isScreenVideo(prod)) incomingScreens.set(p.id, prod.producerId)
        }
      }

      refs.screenProducers.clear()
      for (const [pId, prodId] of incomingScreens) {
        refs.screenProducers.set(pId, prodId)
      }
      let watchedChanged = false
      for (const pId of [...refs.watchedScreens]) {
        if (!incomingScreens.has(pId)) {
          refs.watchedScreens.delete(pId)
          watchedChanged = true
        }
      }
      for (const pId of [...refs.unwatchedScreens]) {
        if (!incomingScreens.has(pId)) refs.unwatchedScreens.delete(pId)
      }
      if (refs.watchedScreens.size === 0 && refs.unwatchedScreens.size === 0 && refs.screenProducers.size === 1) {
        const [firstPeerId] = refs.screenProducers.keys()
        refs.watchedScreens.add(firstPeerId)
        watchedChanged = true
      }
      if (watchedChanged) syncWatchedScreens()

      // consumer'ы, чей producer исчез, пока нас не было
      for (const [id, entry] of [...refs.consumers]) {
        if (!liveProducers.has(entry.consumer.producerId)) removeConsumerTrack(id)
      }

      setRemotePeers((prev) => {
        const byId = new Map(incoming.map((p) => [p.id, p]))
        // живые тайлы не сбрасываем; статус detached подтягиваем с сервера
        const kept = prev
          .filter((p) => byId.has(p.id))
          .map((p) => ({
            ...p,
            detached: Boolean(byId.get(p.id).detached),
            screenProducerId: incomingScreens.get(p.id) ?? null,
          }))
        const keptIds = new Set(kept.map((p) => p.id))
        for (const p of incoming) {
          if (!keptIds.has(p.id)) {
            kept.push({
              id: p.id,
              displayName: p.displayName,
              tracks: {},
              detached: Boolean(p.detached),
              screenProducerId: incomingScreens.get(p.id) ?? null,
            })
          }
        }
        return kept
      })

      for (const prod of liveProducers.values()) {
        const ownerId = producerOwner.get(prod.producerId)
        if (!isScreenVideo(prod) || refs.watchedScreens.has(ownerId)) {
          requestConsume(prod.producerId, ownerId)
        }
        // рассинк пауз (источник замьютился, пока мы были оффлайн)
        const entry = [...refs.consumers.values()].find(
          (c) => c.consumer.producerId === prod.producerId,
        )
        if (!entry) continue
        if (entry.userPaused) {
          entry.producerPaused = Boolean(prod.paused)
          entry.paused = true
          entry.consumer.pause()
          if (entry.needsServerPause) {
            refs.signaling.request('pauseConsumer', { consumerId: entry.consumer.id })
              .then(() => {
                if (refs.consumers.get(entry.consumer.id) === entry) entry.needsServerPause = false
              })
              .catch(() => {})
          }
        } else if (entry.paused !== Boolean(prod.paused)) {
          setProducerPaused({ producerId: prod.producerId }, prod.paused)
        } else {
          entry.producerPaused = Boolean(prod.paused)
        }
      }
    }

    // Идемпотентный вход в комнату (первый вход и повторный при реконнекте)
    async function joinAndPublish(seq) {
      const joined = await refs.signaling.request('join', { displayName: session.displayName })
      if (disposed || seq !== joinSeq) return
      refs.iceServers = joined.iceServers ?? []

      // Сессия сохранена на сервере — оживляем выжившие транспорты ICE-рестартом без нового DTLS
      if (joined.resumed) {
        const serverIds = new Set((joined.transports ?? []).map((t) => t.id))
        const survivors = [refs.sendTransport, refs.recvTransport].filter(
          (t) => t && !t.closed && serverIds.has(t.id) && typeof t.restartIce === 'function',
        )
        if (survivors.length && refs.resumeAttempts < 2) {
          refs.resumeAttempts += 1
          console.warn(`[room] resume: ICE restart ${survivors.length} выживших транспортов`)
          await Promise.all(survivors.map(async (t) => {
            const { iceParameters } = await refs.signaling.request('restartIce', { transportId: t.id })
            if (disposed || seq !== joinSeq || t.closed) return
            await t.restartIce({ iceParameters })
          }))
          if (disposed || seq !== joinSeq) return
          reconcilePeers(joined.peers)
          for (const pid of [...refs.pendingCloseProducers]) {
            refs.pendingCloseProducers.delete(pid)
            refs.signaling.request('closeProducer', { producerId: pid }).catch(() => {})
          }
          joinAttempt = 0
          setPhaseSafe('joined')
          void syncChatHistory(session.roomId)
          return
        }
      }

      const incomingScreens = new Map()
      for (const p of joined.peers) {
        const screenProd = (p.producers ?? []).find(isScreenVideo)
        if (screenProd) incomingScreens.set(p.id, screenProd.producerId)
      }
      refs.screenProducers.clear()
      for (const [pId, prodId] of incomingScreens) {
        refs.screenProducers.set(pId, prodId)
      }
      let watchedChanged = false
      for (const pId of [...refs.watchedScreens]) {
        if (!incomingScreens.has(pId)) {
          refs.watchedScreens.delete(pId)
          watchedChanged = true
        }
      }
      for (const pId of [...refs.unwatchedScreens]) {
        if (!incomingScreens.has(pId)) refs.unwatchedScreens.delete(pId)
      }
      if (refs.watchedScreens.size === 0 && refs.unwatchedScreens.size === 0 && refs.screenProducers.size === 1) {
        const [firstPeerId] = refs.screenProducers.keys()
        refs.watchedScreens.add(firstPeerId)
        watchedChanged = true
      }
      if (watchedChanged) syncWatchedScreens()

      setRemotePeers(
        joined.peers.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          tracks: {},
          detached: Boolean(p.detached),
          screenProducerId: incomingScreens.get(p.id) ?? null,
        })),
      )

      triedProducerIds.clear()
      pendingProducerIds.clear()

      if (!refs.device) {
        const device = new Device()
        await device.load({ routerRtpCapabilities: joined.rtpCapabilities })
        if (disposed || seq !== joinSeq) return
        refs.device = device
      }

      refs.sendTransport?.close()
      refs.sendTransport = null
      closeRecvTransport()
      for (const { consumer } of refs.consumers.values()) consumer.close()
      refs.consumers.clear()
      const screenProducer = refs.producers.get('screen:video')
      screenProducer?.track?.stop?.()
      if (screenProducer && !screenProducer.closed) screenProducer.close()
      setScreenEnabledSync(false)
      setLocalScreenTrack(null)
      refs.producers.clear()
      refs.pendingCloseProducers.clear()

      const sendTransportParams = await refs.signaling.request('createWebRtcTransport', { direction: 'send' })
      if (disposed || seq !== joinSeq || !refs.device) return
      const sendTransport = refs.device.createSendTransport({
        ...sendTransportParams,
        iceServers: refs.iceServers,
      })
      sendTransport.on('connect', ({ dtlsParameters }, callback, errback) => {
        refs.signaling
          .request('connectWebRtcTransport', { transportId: sendTransport.id, dtlsParameters })
          .then(callback)
          .catch(errback)
      })
      sendTransport.on('produce', ({ kind, rtpParameters, appData }, callback, errback) => {
        refs.signaling
          .request('produce', {
            transportId: sendTransport.id,
            kind,
            rtpParameters,
            source: appData?.source,
          })
          .then(({ id }) => callback({ id }))
          .catch(errback)
      })
      refs.sendTransport = sendTransport
      watchTransport(sendTransport, 'send')

      // При StrictMode remount треки из extraLocalTracks могли остановиться в cleanup первого маунта
      if (refs.rawAudioTrack?.readyState === 'ended' && navigator.mediaDevices?.getUserMedia) {
        try {
          const micId = selectedDevicesRef.current.micId
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              echoCancellation: true,
              noiseSuppression: !deepFilterEnabledRef.current,
              autoGainControl: true,
              ...(micId ? { deviceId: { ideal: micId } } : {}),
            },
          })
          if (disposed || seq !== joinSeq) {
            stream.getTracks().forEach((t) => t.stop())
            return
          }
          const track = stream.getAudioTracks()[0] ?? null
          if (track) refs.extraLocalTracks.add(track)
          setRawAudioTrack(track)
          refs.activeTracks.audio = track
          setLocalAudioTrack(track)
          if (track) setAudioEnabled(true)
        } catch (err) {
          console.warn('[useRoom] не удалось переоткрыть микрофон:', err)
          setRawAudioTrack(null)
          refs.activeTracks.audio = null
          setLocalAudioTrack(null)
          setAudioEnabled(false)
        }
      }
      if (refs.activeTracks.video?.readyState === 'ended' && navigator.mediaDevices?.getUserMedia) {
        try {
          const cameraId = selectedDevicesRef.current.cameraId
          const stream = await navigator.mediaDevices.getUserMedia({
            video: cameraId ? { deviceId: { ideal: cameraId } } : true,
          })
          if (disposed || seq !== joinSeq) {
            stream.getTracks().forEach((t) => t.stop())
            return
          }
          const track = stream.getVideoTracks()[0] ?? null
          if (track) refs.extraLocalTracks.add(track)
          refs.activeTracks.video = track
          setLocalVideoTrack(track)
          if (track) setVideoEnabled(true)
        } catch (err) {
          console.warn('[useRoom] не удалось переоткрыть камеру:', err)
          refs.activeTracks.video = null
          setLocalVideoTrack(null)
          setVideoEnabled(false)
        }
      }

      const publishes = []
      let audioTrack = audioEnabledRef.current ? refs.activeTracks.audio : null
      if (audioEnabledRef.current && refs.rawAudioTrack && (!pipelineRef.current || pipelineRef.current.rawTrack !== refs.rawAudioTrack)) {
        try {
          const pipeline = await ensureAudioPipeline(refs.rawAudioTrack)
          if (disposed || seq !== joinSeq) {
            pipeline?.cleanup?.()
            if (pipeline && pipelineRef.current === pipeline) pipelineRef.current = null
            return
          }
          if (pipeline?.track) {
            audioTrack = pipeline.track
            refs.activeTracks.audio = pipeline.track
            setLocalAudioTrack(pipeline.track)
          } else {
            // Конкурентная смена устройства или trackended — берём актуальный трек без отмены входа
            audioTrack = refs.activeTracks.audio
          }
        } catch (err) {
          console.warn('[useRoom] ошибка запуска DeepFilterNet:', err)
          audioTrack = refs.activeTracks.audio
        }
      }
      if (audioTrack?.readyState === 'ended') audioTrack = null
      let videoTrack = videoEnabledRef.current ? refs.activeTracks.video : null
      if (videoTrack?.readyState === 'ended') {
        cleanupVideoState()
        videoTrack = null
      }
      async function publishWebcamAudio(track, expectedRaw) {
        const isJoinAudioStale = () =>
          disposed ||
          seq !== joinSeq ||
          r.current.sendTransport !== sendTransport ||
          r.current.rawAudioTrack !== expectedRaw ||
          r.current.activeTracks.audio !== track ||
          expectedRaw?.readyState === 'ended' ||
          track.readyState === 'ended'
        track.enabled = audioEnabledRef.current
        if (expectedRaw) expectedRaw.enabled = audioEnabledRef.current
        try {
          const p = await produceWithTimeout(
            sendTransport,
            { track, stopTracks: false, appData: { source: 'webcam' } },
            'публикация аудио',
            () => r.current.signaling,
            isJoinAudioStale,
          )
          if (isJoinAudioStale()) {
            if (!p.closed) p.close()
            r.current.signaling?.request('closeProducer', { producerId: p.id }).catch(() => {})
            if (!disposed && seq === joinSeq && r.current.rawAudioTrack === expectedRaw && r.current.activeTracks.audio === track) {
              cleanupAudioState()
            }
            return
          }
          watchProducer(p, 'webcam:audio')
        } catch (err) {
          const trackDead =
            r.current.rawAudioTrack !== expectedRaw ||
            r.current.activeTracks.audio !== track ||
            expectedRaw?.readyState === 'ended' ||
            track.readyState === 'ended'
          if (!disposed && seq === joinSeq && trackDead) {
            if (r.current.rawAudioTrack === expectedRaw && r.current.activeTracks.audio === track) cleanupAudioState()
            return
          }
          throw err
        }
      }

      async function publishWebcamVideo(track) {
        const isJoinVideoStale = () =>
          disposed ||
          seq !== joinSeq ||
          r.current.sendTransport !== sendTransport ||
          r.current.activeTracks.video !== track ||
          track.readyState === 'ended'
        track.enabled = videoEnabledRef.current
        try {
          const p = await produceWithTimeout(
            sendTransport,
            { track, stopTracks: false, appData: { source: 'webcam' } },
            'публикация видео',
            () => r.current.signaling,
            isJoinVideoStale,
          )
          if (isJoinVideoStale()) {
            if (!p.closed) p.close()
            r.current.signaling?.request('closeProducer', { producerId: p.id }).catch(() => {})
            if (
              !disposed &&
              seq === joinSeq &&
              r.current.activeTracks.video === track &&
              track.readyState === 'ended'
            ) {
              cleanupVideoState()
            }
            return
          }
          watchProducer(p, 'webcam:video')
        } catch (err) {
          const trackDead =
            r.current.activeTracks.video !== track ||
            track.readyState === 'ended'
          if (!disposed && seq === joinSeq && trackDead) {
            if (r.current.activeTracks.video === track) cleanupVideoState()
            return
          }
          throw err
        }
      }

      if (audioEnabledRef.current && audioTrack) publishes.push(publishWebcamAudio(audioTrack, refs.rawAudioTrack))
      if (videoEnabledRef.current && videoTrack) publishes.push(publishWebcamVideo(videoTrack))
      await Promise.all(publishes)
      if (disposed || seq !== joinSeq) return

      // сверяем активные треки с продюсерами, если устройство сменили во время produceWithTimeout
      while (!disposed && seq === joinSeq && refs.sendTransport === sendTransport && !sendTransport.closed) {
        const curAudio = refs.activeTracks.audio
        const curAudioProd = refs.producers.get('webcam:audio')
        if (audioEnabledRef.current && curAudio && curAudio.readyState === 'live' && refs.rawAudioTrack?.readyState !== 'ended') {
          if (curAudioProd && !curAudioProd.closed) {
            if (!refs.replacingTracks.audio && curAudioProd.track !== curAudio) {
              await curAudioProd.replaceTrack({ track: curAudio })
              continue
            }
          } else {
            await publishWebcamAudio(curAudio, refs.rawAudioTrack)
            if (refs.activeTracks.audio !== curAudio || refs.producers.get('webcam:audio') !== curAudioProd) {
              continue
            }
          }
        }

        const curVideo = refs.activeTracks.video
        const curVideoProd = refs.producers.get('webcam:video')
        if (videoEnabledRef.current && curVideo && curVideo.readyState === 'live') {
          if (curVideoProd && !curVideoProd.closed) {
            if (!refs.replacingTracks.video && curVideoProd.track !== curVideo) {
              await curVideoProd.replaceTrack({ track: curVideo })
              continue
            }
          } else {
            await publishWebcamVideo(curVideo)
            if (refs.activeTracks.video !== curVideo || refs.producers.get('webcam:video') !== curVideoProd) {
              continue
            }
          }
        }

        break
      }
      if (disposed || seq !== joinSeq) return

      joinAttempt = 0
      refs.resumeAttempts = 0
      setPhaseSafe('joined')
      void syncChatHistory(session.roomId)

      for (const peer of joined.peers) {
        for (const producer of peer.producers ?? []) {
          if (!isScreenVideo(producer)) {
            requestConsume(producer.producerId, peer.id)
          } else if (
            refs.watchedScreens.has(peer.id) &&
            refs.screenProducers.get(peer.id) === producer.producerId
          ) {
            refs.consumeScreen(peer.id, producer.producerId)
          }
        }
      }
      // Добираем producers, пришедшие по уведомлению пока грузился Device
      for (const [producerId, { peerId: pendingPeerId, isScreen }] of [...pendingProducerIds]) {
        pendingProducerIds.delete(producerId)
        if (isScreen) {
          if (refs.watchedScreens.has(pendingPeerId) && refs.screenProducers.get(pendingPeerId) === producerId) {
            refs.consumeScreen(pendingPeerId, producerId)
          }
        } else {
          requestConsume(producerId, pendingPeerId)
        }
      }
    }

    async function runJoin() {
      const seq = ++joinSeq
      clearTimeout(joinRetryTimer)
      if (refs.signaling?.terminal) return
      if (phaseRef.current === 'joined') setPhaseSafe('reconnecting')
      try {
        await joinAndPublish(seq)
      } catch (e) {
        if (disposed || seq !== joinSeq || refs.signaling?.terminal) return
        if (e.code && ERROR_TEXT[e.code]) {
          if (e.code === 'room_closed') {
            chatClosedRef.current = true
            setChatClosed(true)
            setChatError(ERROR_TEXT.room_closed)
          }
          refs.signaling?.close()
          setPhaseSafe('error')
          setError(ERROR_TEXT[e.code])
          return
        }
        // Транзиентный сбой сети (например, Firefox в offline не создаёт RTCPeerConnection) — повторяем с backoff
        console.warn('[room] вход не удался, повторим:', e.message)
        joinAttempt += 1
        const delay = Math.min(JOIN_RETRY_BASE_MS * 2 ** (joinAttempt - 1), JOIN_RETRY_MAX_MS)
          * (0.75 + Math.random() * 0.5)
        joinRetryTimer = setTimeout(runJoin, delay)
      }
    }

    const signaling = new SignalingClient({
      roomId: session.roomId,
      peerId,
      onNotification: handleNotification,
      onOpen: () => {
        if (!disposed) {
          lastServerError = null
          runJoin()
        }
      },
      onStatusChange: (status) => {
        if (disposed) return
        if (status === 'reconnecting') {
          setPhaseSafe('reconnecting')
        } else if (status === 'closed' && !signaling.closedByUs && phaseRef.current !== 'error') {
          clearTimeout(joinRetryTimer)
          setError(lastServerError || 'Ошибка подключения к комнате')
          setPhaseSafe('error')
        }
      },
      onReplaced: () => {
        if (disposed) return
        setPhaseSafe('error')
        setError('Встреча открыта в другой вкладке — подключение перенесено туда')
      },
    })
    refs.signaling = signaling

    // Без Navigation API (Firefox/Safari) F5 неотличим от закрытия вкладки — оставляем сессию на grace
    let navTrackingActive = false
    let pageReloading = false
    const onNavigate = (e) => {
      pageReloading = e?.navigationType === 'reload'
    }
    const onNavigateError = () => {
      pageReloading = false
    }
    try {
      if (typeof window.navigation?.addEventListener === 'function') {
        window.navigation.addEventListener('navigate', onNavigate)
        window.navigation.addEventListener('navigateerror', onNavigateError)
        navTrackingActive = true
      }
    } catch {
      // Navigation API отсутствует
    }
    const onPageHide = (event) => {
      if (disposed || !navTrackingActive) return
      if (event.persisted || pageReloading) return // bfcache или перезагрузка — сессию не закрываем
      refs.signaling?.close()
    }
    window.addEventListener('pagehide', onPageHide)

    return () => {
      disposed = true
      clearTimeout(joinRetryTimer)
      chatSyncTokenRef.current += 1
      window.removeEventListener('pagehide', onPageHide)
      if (navTrackingActive) {
        window.navigation?.removeEventListener?.('navigate', onNavigate)
        window.navigation?.removeEventListener?.('navigateerror', onNavigateError)
      }
      refs.signaling?.close()
      refs.sendTransport?.close()
      closeRecvTransport()
      for (const { consumer } of refs.consumers.values()) consumer.close()
      refs.consumers.clear()
      pipelineSeqRef.current += 1
      pipelineRef.current?.cleanup?.()
      pipelineRef.current = null
      detachRawAudioListener(refs.rawAudioTrack)
      // pipeline.cleanup() остановил processedTrack — возвращаем ссылку на живой rawAudioTrack
      refs.activeTracks.audio = refs.rawAudioTrack
      for (const track of refs.extraLocalTracks) track.stop()
      refs.extraLocalTracks.clear()
      refs.producers.get('screen:video')?.track?.stop?.()
      refs.producers.clear()
      refs.watchedScreens.clear()
      refs.unwatchedScreens.clear()
      refs.screenProducers.clear()
      refs.consumeScreen = null
      refs.pendingCloseProducers.clear()
      refs.signaling = null
      refs.device = null
      refs.sendTransport = null
      refs.audioTogglePromise = null
      refs.audioChangePromise = null
      refs.videoTogglePromise = null
      refs.videoChangePromise = null
      refs.replacingTracks = { audio: null, video: null }
    }
  }, [session, myPeerId, syncChatHistory, watchProducer, ensureAudioPipeline, setRawAudioTrack, detachRawAudioListener, cleanupAudioState, cleanupVideoState])

  const detachMediaForPreJoin = useCallback(() => {
    const refs = r.current
    const audioTrack = audioEnabledRef.current && isTrackLive(refs.rawAudioTrack)
      ? refs.rawAudioTrack
      : null
    const videoTrack = videoEnabledRef.current && isTrackLive(refs.activeTracks.video)
      ? refs.activeTracks.video
      : null
    detachRawAudioListener(refs.rawAudioTrack)
    if (audioTrack) refs.extraLocalTracks.delete(audioTrack)
    if (videoTrack) refs.extraLocalTracks.delete(videoTrack)
    refs.rawAudioTrack = null
    refs.activeTracks.video = null
    return {
      audioTrack,
      videoTrack,
      audioEnabled: Boolean(audioTrack),
      videoEnabled: Boolean(videoTrack),
      deepFilterEnabled: deepFilterEnabledRef.current,
      devices: { ...selectedDevicesRef.current },
    }
  }, [detachRawAudioListener])

  return {
    phase, error, remotePeers,
    watchedScreens, watchScreen, unwatchScreen,
    audioEnabled, videoEnabled, localVideoTrack, localAudioTrack,
    screenEnabled, localScreenTrack, supportsScreenShare: isScreenShareSupported(),
    deepFilterEnabled, toggleDeepFilter,
    attenuationDb, setAttenuationDb,
    selectedDevices, changeAudioDevice, changeVideoDevice,
    toggleAudio, toggleVideo, toggleScreenShare,
    detachMediaForPreJoin,
    myPeerId,
    chatMessages,
    chatUnreadCount,
    chatError,
    chatSending,
    chatClosed,
    chatOpen,
    setChatOpen,
    markChatRead,
    sendChatMessage,
    deleteChatMessage,
  }
}
