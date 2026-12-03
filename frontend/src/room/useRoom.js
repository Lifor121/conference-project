import { useCallback, useEffect, useRef, useState } from 'react'
import { Device } from 'mediasoup-client'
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

// remotePeers: [{ id, displayName, tracks: { 'webcam:audio' | 'webcam:video' | 'screen:video': MediaStreamTrack } }]
export function useRoom({ session }) {
  const [phase, setPhase] = useState('connecting') // connecting | joined | reconnecting | error
  const phaseRef = useRef('connecting')
  const setPhaseSafe = (p) => { phaseRef.current = p; setPhase(p) }
  const [error, setError] = useState(null)
  const [remotePeers, setRemotePeers] = useState([])

  const [audioEnabled, setAudioEnabledState] = useState(session.audioEnabled)
  const [videoEnabled, setVideoEnabledState] = useState(session.videoEnabled)
  const [localVideoTrack, setLocalVideoTrack] = useState(
    () => session.stream?.getVideoTracks()[0] ?? null,
  )
  const [localAudioTrack, setLocalAudioTrack] = useState(
    () => session.stream?.getAudioTracks()[0] ?? null,
  )
  const [screenEnabled, setScreenEnabled] = useState(false)
  const [localScreenTrack, setLocalScreenTrack] = useState(null)
  const screenEnabledRef = useRef(false)
  // ref-зеркала: обработчики читают актуальное значение без stale-замыканий
  const audioEnabledRef = useRef(session.audioEnabled)
  const videoEnabledRef = useRef(session.videoEnabled)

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
    consumers: new Map(),       // consumerId -> { consumer, peerId, key }
    resumeAttempts: 0,          // счётчик попыток ICE restart до полной пересборки
    extraLocalTracks: new Set(),
    rawAudioTrack: session.stream?.getAudioTracks()[0] ?? null,
    // Живые локальные треки переживают обрыв сети и перепубликуются на новый транспорт
    activeTracks: {
      audio: session.stream?.getAudioTracks()[0] ?? null,
      video: session.stream?.getVideoTracks()[0] ?? null,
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
    try {
      await refs.signaling?.request('closeProducer', { producerId })
    } catch {
      // сокет уже мог закрыться
    }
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
      refs.producers.delete(key)
      if (!producer.closed) producer.close()
      refs.signaling?.request('closeProducer', { producerId: producer.id }).catch(() => {})
      if (key === 'webcam:audio') {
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
      }
      if (key === 'webcam:video') {
        videoEnabledRef.current = false
        setVideoEnabledState(false)
        if (refs.activeTracks.video) {
          refs.extraLocalTracks.delete(refs.activeTracks.video)
          refs.activeTracks.video.stop()
          refs.activeTracks.video = null
        }
        setLocalVideoTrack(null)
      }
    })
  }, [stopScreenShare])

  // --- контролы (вызываются из RoomView) ---

  const changeAudioDevice = useCallback(async (deviceId) => {
    setSelectedDevices((prev) => ({ ...prev, micId: deviceId }))
    const refs = r.current
    if (!refs.rawAudioTrack) {
      return
    }

    let newRawTrack = null
    try {
      const constraints = {
        audio: {
          echoCancellation: true,
          noiseSuppression: !deepFilterEnabledRef.current,
          autoGainControl: true,
          ...(deviceId ? { deviceId: { exact: deviceId } } : {}),
        },
      }
      const signaling = refs.signaling
      const stream = await navigator.mediaDevices.getUserMedia(constraints)
      if (refs.signaling !== signaling) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      newRawTrack = stream.getAudioTracks()[0]
      if (!newRawTrack) throw new Error('Микрофон не найден')

      const oldRawTrack = refs.rawAudioTrack
      refs.extraLocalTracks.add(newRawTrack)
      refs.rawAudioTrack = newRawTrack

      const pipeline = await ensureAudioPipeline(newRawTrack)
      if (!pipeline) {
        refs.extraLocalTracks.delete(newRawTrack)
        newRawTrack.stop()
        return
      }
      const trackToProduce = pipeline.track || newRawTrack

      trackToProduce.enabled = audioEnabledRef.current
      newRawTrack.enabled = audioEnabledRef.current
      refs.activeTracks.audio = trackToProduce
      setLocalAudioTrack(trackToProduce)

      const producer = refs.producers.get('webcam:audio')
      if (producer && !producer.closed) {
        await producer.replaceTrack({ track: trackToProduce })
      }

      if (oldRawTrack && oldRawTrack !== newRawTrack) {
        refs.extraLocalTracks.delete(oldRawTrack)
        oldRawTrack.stop()
      }
    } catch (err) {
      if (newRawTrack) {
        refs.extraLocalTracks.delete(newRawTrack)
        newRawTrack.stop()
        if (refs.rawAudioTrack === newRawTrack) refs.rawAudioTrack = null
        if (pipelineRef.current?.rawTrack === newRawTrack) {
          pipelineSeqRef.current += 1
          pipelineRef.current.cleanup?.()
          pipelineRef.current = null
        }
      }
      console.error('[useRoom] Ошибка смены микрофона:', err)
      throw err
    }
  }, [ensureAudioPipeline])

  const changeVideoDevice = useCallback(async (deviceId) => {
    setSelectedDevices((prev) => ({ ...prev, cameraId: deviceId }))
    const refs = r.current
    if (!refs.activeTracks.video) {
      return
    }

    try {
      const constraints = {
        video: deviceId ? { deviceId: { exact: deviceId } } : true,
      }
      const signaling = refs.signaling
      const stream = await navigator.mediaDevices.getUserMedia(constraints)
      if (refs.signaling !== signaling) {
        stream.getTracks().forEach((t) => t.stop())
        return
      }
      const newTrack = stream.getVideoTracks()[0]
      if (!newTrack) throw new Error('Камера не найдена')

      const oldTrack = refs.activeTracks.video
      refs.extraLocalTracks.add(newTrack)
      refs.activeTracks.video = newTrack
      newTrack.enabled = videoEnabledRef.current
      setLocalVideoTrack(newTrack)

      const producer = refs.producers.get('webcam:video')
      if (producer && !producer.closed) {
        await producer.replaceTrack({ track: newTrack })
      }

      if (oldTrack && oldTrack !== newTrack) {
        refs.extraLocalTracks.delete(oldTrack)
        oldTrack.stop()
      }
    } catch (err) {
      console.error('[useRoom] Ошибка смены камеры:', err)
      throw err
    }
  }, [])

  async function toggleAudio() {
    const refs = r.current
    if (!refs.signaling) return
    const producer = refs.producers.get('webcam:audio')
    try {
      if (!producer) {
        const signaling = refs.signaling
        const stream = await navigator.mediaDevices.getUserMedia({
          audio: {
            echoCancellation: true,
            noiseSuppression: !deepFilterEnabledRef.current,
            autoGainControl: true,
            ...(selectedDevicesRef.current.micId
              ? { deviceId: { exact: selectedDevicesRef.current.micId } }
              : {}),
          },
        })
        if (refs.signaling !== signaling) {
          stream.getTracks().forEach((t) => t.stop())
          return
        }
        const rawTrack = stream.getAudioTracks()[0]
        if (!rawTrack) throw new Error('Микрофон не найден')
        refs.extraLocalTracks.add(rawTrack)
        refs.rawAudioTrack = rawTrack

        let trackToProduce = rawTrack
        let createdPipeline = null
        try {
          const pipeline = await ensureAudioPipeline(rawTrack)
          if (!pipeline) {
            refs.extraLocalTracks.delete(rawTrack)
            rawTrack.stop()
            if (refs.rawAudioTrack === rawTrack) refs.rawAudioTrack = null
            return
          }
          createdPipeline = pipeline
          if (pipeline.track) {
            trackToProduce = pipeline.track
          }
        } catch (e) {
          console.warn('[useRoom] ошибка создания DeepFilterNet пайплайна:', e)
        }
        if (refs.signaling !== signaling) {
          refs.extraLocalTracks.delete(rawTrack)
          rawTrack.stop()
          if (refs.rawAudioTrack === rawTrack) refs.rawAudioTrack = null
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
          const p = await produceWithTimeout(
            transport,
            { track: trackToProduce, stopTracks: false, appData: { source: 'webcam' } },
            'публикация аудио',
            () => r.current.signaling,
            () => r.current.sendTransport !== transport,
          )
          watchProducer(p, 'webcam:audio')
          refs.activeTracks.audio = trackToProduce
          setLocalAudioTrack(trackToProduce)
          setAudioEnabled(true)
        } catch (e) {
          refs.extraLocalTracks.delete(rawTrack)
          rawTrack.stop()
          if (refs.rawAudioTrack === rawTrack) refs.rawAudioTrack = null
          if (createdPipeline && pipelineRef.current === createdPipeline) {
            pipelineSeqRef.current += 1
            pipelineRef.current.cleanup?.()
            pipelineRef.current = null
          }
          throw e
        }
        return
      }
      if (audioEnabledRef.current) {
        producer.pause()
        await refs.signaling.request('pauseProducer', { producerId: producer.id })
        setAudioEnabled(false)
        if (refs.rawAudioTrack) refs.rawAudioTrack.enabled = false
        if (refs.activeTracks.audio) refs.activeTracks.audio.enabled = false
      } else {
        producer.resume()
        await refs.signaling.request('resumeProducer', { producerId: producer.id })
        setAudioEnabled(true)
        if (refs.rawAudioTrack) refs.rawAudioTrack.enabled = true
        if (refs.activeTracks.audio) refs.activeTracks.audio.enabled = true
      }
    } catch (e) {
      console.error('[toggleAudio]', e.message)
    }
  }

  async function toggleVideo() {
    const refs = r.current
    if (!refs.signaling) return
    const producer = refs.producers.get('webcam:video')
    try {
      if (!producer) {
        const signaling = refs.signaling
        const stream = await navigator.mediaDevices.getUserMedia({
          video: selectedDevicesRef.current.cameraId
            ? { deviceId: { exact: selectedDevicesRef.current.cameraId } }
            : true,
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
          const p = await produceWithTimeout(
            transport,
            { track, stopTracks: false, appData: { source: 'webcam' } },
            'публикация видео',
            () => r.current.signaling,
            () => r.current.sendTransport !== transport,
          )
          watchProducer(p, 'webcam:video')
          refs.extraLocalTracks.add(track)
          refs.activeTracks.video = track
          setLocalVideoTrack(track)
          setVideoEnabled(true)
        } catch (e) {
          track.stop()
          throw e
        }
        return
      }
      if (videoEnabledRef.current) {
        producer.pause()
        await refs.signaling.request('pauseProducer', { producerId: producer.id })
        setVideoEnabled(false)
      } else {
        producer.resume()
        await refs.signaling.request('resumeProducer', { producerId: producer.id })
        setVideoEnabled(true)
      }
    } catch (e) {
      console.error('[toggleVideo]', e.message)
    }
  }

  async function toggleScreenShare() {
    const refs = r.current
    if (!refs.signaling || !refs.sendTransport) return
    if (screenEnabledRef.current) {
      await stopScreenShare()
      return
    }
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

  useEffect(() => {
    let disposed = false
    const refs = r.current
    const peerId = getStablePeerId()

    // Отложенные producers (пришли до инициализации Device) и защита от дубля consume
    const pendingProducerIds = new Set()
    const triedProducerIds = new Set()

    // joinSeq отсекает устаревшие попытки входа при быстрых переподключениях
    let joinSeq = 0
    let joinRetryTimer = 0
    let joinAttempt = 0

    function addPeer(peerId_, displayName) {
      setRemotePeers((prev) =>
        prev.some((p) => p.id === peerId_)
          ? prev
          : [...prev, { id: peerId_, displayName, tracks: {}, detached: false }],
      )
    }

    function removePeer(peerId_) {
      for (const [id, entry] of [...refs.consumers]) {
        if (entry.peerId === peerId_) removeConsumerTrack(id)
      }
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

      const initialPaused = Boolean(data.producerPaused)
      if (initialPaused) consumer.pause()

      const key = `${data.source}:${data.kind}` // webcam:audio | webcam:video | screen:video
      const entry = { consumer, peerId: data.peerId, key, paused: initialPaused }
      refs.consumers.set(consumer.id, entry)
      consumer.on('transportclose', () => removeConsumerTrack(consumer.id))

      if (initialPaused) {
        // если источник уже на паузе — трек в UI не показываем, consumer не резюмим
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
        console.warn('[consume] не удалось возобновить приём:', e.message)
      }
    }

    function requestConsume(producerId) {
      if (triedProducerIds.has(producerId)) return
      triedProducerIds.add(producerId)
      if (!refs.device) {
        pendingProducerIds.add(producerId) // Device ещё не готов — отложим
        return
      }
      consumeProducer({ producerId }).catch((e) => {
        console.error('[consume] не удалось начать приём:', e.message)
        triedProducerIds.delete(producerId) // разрешаем повторную попытку
      })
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
      const nextPaused = Boolean(paused)
      for (const entry of refs.consumers.values()) {
        if (entry.consumer.producerId !== producerId) continue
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
          requestConsume(data.producerId)
          break
        case 'producerClosed':
          for (const [id, entry] of [...refs.consumers]) {
            if (entry.consumer.producerId === data.producerId) removeConsumerTrack(id)
          }
          break
        case 'producerPaused':
          setProducerPaused(data, true)
          break
        case 'producerResumed':
          setProducerPaused(data, false)
          break
        case 'consumerClosed':
          removeConsumerTrack(data.consumerId)
          break
        case 'mediaStalled':
          // Signaling жив, но исходящее медиа не доходит до SFU — пересобираем транспорты
          scheduleFullRecovery('сервер не получает наше медиа')
          break
      }
    }

    // Синхронизируем список участников после реконнекта без сброса живых видеоплиток
    function reconcilePeers(incoming) {
      const liveProducers = new Map()
      for (const p of incoming) {
        for (const prod of p.producers ?? []) liveProducers.set(prod.producerId, prod)
      }

      // consumer'ы, чей producer исчез, пока нас не было
      for (const [id, entry] of [...refs.consumers]) {
        if (!liveProducers.has(entry.consumer.producerId)) removeConsumerTrack(id)
      }

      setRemotePeers((prev) => {
        const byId = new Map(incoming.map((p) => [p.id, p]))
        // живые тайлы не сбрасываем; статус detached подтягиваем с сервера
        const kept = prev
          .filter((p) => byId.has(p.id))
          .map((p) => ({ ...p, detached: Boolean(byId.get(p.id).detached) }))
        const keptIds = new Set(kept.map((p) => p.id))
        for (const p of incoming) {
          if (!keptIds.has(p.id)) {
            kept.push({ id: p.id, displayName: p.displayName, tracks: {}, detached: Boolean(p.detached) })
          }
        }
        return kept
      })

      for (const prod of liveProducers.values()) {
        requestConsume(prod.producerId)
        // рассинк пауз (источник замьютился, пока мы были оффлайн)
        const entry = [...refs.consumers.values()].find(
          (c) => c.consumer.producerId === prod.producerId,
        )
        if (entry && entry.paused !== Boolean(prod.paused)) {
          setProducerPaused({ producerId: prod.producerId }, prod.paused)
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
          joinAttempt = 0
          setPhaseSafe('joined')
          return
        }
      }

      setRemotePeers(
        joined.peers.map((p) => ({
          id: p.id,
          displayName: p.displayName,
          tracks: {},
          detached: Boolean(p.detached),
        })),
      )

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
      triedProducerIds.clear()
      pendingProducerIds.clear()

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
              ...(micId ? { deviceId: { exact: micId } } : {}),
            },
          })
          if (disposed || seq !== joinSeq) {
            stream.getTracks().forEach((t) => t.stop())
            return
          }
          const track = stream.getAudioTracks()[0] ?? null
          if (track) refs.extraLocalTracks.add(track)
          refs.rawAudioTrack = track
          refs.activeTracks.audio = track
          setLocalAudioTrack(track)
        } catch (err) {
          console.warn('[useRoom] не удалось переоткрыть микрофон:', err)
          refs.rawAudioTrack = null
          refs.activeTracks.audio = null
          setLocalAudioTrack(null)
          setAudioEnabled(false)
        }
      }
      if (refs.activeTracks.video?.readyState === 'ended' && navigator.mediaDevices?.getUserMedia) {
        try {
          const cameraId = selectedDevicesRef.current.cameraId
          const stream = await navigator.mediaDevices.getUserMedia({
            video: cameraId ? { deviceId: { exact: cameraId } } : true,
          })
          if (disposed || seq !== joinSeq) {
            stream.getTracks().forEach((t) => t.stop())
            return
          }
          const track = stream.getVideoTracks()[0] ?? null
          if (track) refs.extraLocalTracks.add(track)
          refs.activeTracks.video = track
          setLocalVideoTrack(track)
        } catch (err) {
          console.warn('[useRoom] не удалось переоткрыть камеру:', err)
          refs.activeTracks.video = null
          setLocalVideoTrack(null)
          setVideoEnabled(false)
        }
      }

      const publishes = []
      let audioTrack = refs.activeTracks.audio
      if (refs.rawAudioTrack && (!pipelineRef.current || pipelineRef.current.rawTrack !== refs.rawAudioTrack)) {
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
      const videoTrack = refs.activeTracks.video
      if (audioTrack) {
        audioTrack.enabled = audioEnabledRef.current
        if (refs.rawAudioTrack) refs.rawAudioTrack.enabled = audioEnabledRef.current
        publishes.push(
          produceWithTimeout(
            sendTransport,
            { track: audioTrack, stopTracks: false, appData: { source: 'webcam' } },
            'публикация аудио',
            () => r.current.signaling,
            () => disposed || seq !== joinSeq,
          ).then((p) => watchProducer(p, 'webcam:audio')),
        )
      }
      if (videoTrack) {
        videoTrack.enabled = videoEnabledRef.current
        publishes.push(
          produceWithTimeout(
            sendTransport,
            { track: videoTrack, stopTracks: false, appData: { source: 'webcam' } },
            'публикация видео',
            () => r.current.signaling,
            () => disposed || seq !== joinSeq,
          ).then((p) => watchProducer(p, 'webcam:video')),
        )
      }
      await Promise.all(publishes)
      if (disposed || seq !== joinSeq) return

      const pauses = []
      const audioProducer = refs.producers.get('webcam:audio')
      if (
        audioProducer &&
        !audioProducer.closed &&
        refs.activeTracks.audio &&
        audioProducer.track !== refs.activeTracks.audio &&
        refs.activeTracks.audio.readyState === 'live'
      ) {
        await audioProducer.replaceTrack({ track: refs.activeTracks.audio })
        if (disposed || seq !== joinSeq) return
      }
      if (audioTrack && audioProducer && !audioEnabledRef.current) {
        audioProducer.pause()
        pauses.push(refs.signaling.request('pauseProducer', {
          producerId: audioProducer.id,
        }))
      }
      const videoProducer = refs.producers.get('webcam:video')
      if (videoTrack && videoProducer && !videoEnabledRef.current) {
        videoProducer.pause()
        pauses.push(refs.signaling.request('pauseProducer', {
          producerId: videoProducer.id,
        }))
      }
      await Promise.all(pauses)
      if (disposed || seq !== joinSeq) return

      joinAttempt = 0
      refs.resumeAttempts = 0
      setPhaseSafe('joined')

      for (const peer of joined.peers) {
        for (const producer of peer.producers ?? []) {
          requestConsume(producer.producerId)
        }
      }
      // Добираем producers, пришедшие по уведомлению пока грузился Device
      for (const producerId of [...pendingProducerIds]) {
        pendingProducerIds.delete(producerId)
        requestConsume(producerId)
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
        if (!disposed) runJoin()
      },
      onStatusChange: (status) => {
        if (disposed) return
        if (status === 'reconnecting') setPhaseSafe('reconnecting')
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
      // pipeline.cleanup() остановил processedTrack — возвращаем ссылку на живой rawAudioTrack
      refs.activeTracks.audio = refs.rawAudioTrack
      for (const track of refs.extraLocalTracks) track.stop()
      refs.extraLocalTracks.clear()
      refs.producers.get('screen:video')?.track?.stop?.()
      refs.producers.clear()
      refs.signaling = null
      refs.device = null
      refs.sendTransport = null
    }
  }, [session, watchProducer, ensureAudioPipeline])

  return {
    phase, error, remotePeers,
    audioEnabled, videoEnabled, localVideoTrack, localAudioTrack,
    screenEnabled, localScreenTrack, supportsScreenShare: isScreenShareSupported(),
    deepFilterEnabled, toggleDeepFilter,
    attenuationDb, setAttenuationDb,
    selectedDevices, changeAudioDevice, changeVideoDevice,
    toggleAudio, toggleVideo, toggleScreenShare,
  }
}
