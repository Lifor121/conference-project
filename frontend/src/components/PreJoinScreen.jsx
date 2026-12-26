import { useCallback, useEffect, useRef, useState } from 'react'
import CatLogo from './CatLogo.jsx'
import ThemeToggle from './ThemeToggle.jsx'
import {
  MicIcon,
  MicOffIcon,
  VideoIcon,
  VideoOffIcon,
  CopyIcon,
  CheckIcon,
  ChevronLeftIcon,
} from './icons.jsx'
import {
  getSavedDeepFilterEnabled,
  setSavedDeepFilterEnabled,
} from '../audio/deepFilterNet.js'
import {
  getSavedCameraEnabled,
  getSavedMicEnabled,
  setSavedCameraEnabled,
  setSavedMicEnabled,
} from '../preferences.js'

const DEFAULT_NAME = 'Гость'
const DISPLAY_NAME_KEY = 'pettyconf:displayName'

function getSavedDisplayName() {
  try {
    return localStorage.getItem(DISPLAY_NAME_KEY) || localStorage.getItem('vc:displayName') || ''
  } catch {
    return ''
  }
}

function saveDisplayName(name) {
  try {
    localStorage.setItem(DISPLAY_NAME_KEY, name)
  } catch {
    // хранилище может быть заблокировано в приватном режиме
  }
}

async function queryPermissionState(name) {
  try {
    const status = await navigator.permissions?.query?.({ name })
    return status?.state ?? null
  } catch {
    return null
  }
}

function buildAudioConstraints(deviceId, { ideal = false, deepFilter = false } = {}) {
  return {
    echoCancellation: true,
    noiseSuppression: !deepFilter,
    autoGainControl: true,
    ...(deviceId ? { deviceId: ideal ? { ideal: deviceId } : { exact: deviceId } } : {}),
  }
}

function buildVideoConstraints(deviceId, { ideal = false } = {}) {
  if (!deviceId) return true
  return { deviceId: ideal ? { ideal: deviceId } : { exact: deviceId } }
}

function isTrackLive(track) {
  return Boolean(track && track.readyState !== 'ended')
}

export default function PreJoinScreen({ roomId, initialMedia = null, onJoin, onGoHome = null }) {
  const videoRef = useRef(null)
  const streamRef = useRef(null)
  const handedOffRef = useRef(false)
  const aliveRef = useRef(true)
  const acquireSeqRef = useRef({ audio: 0, video: 0 })
  const initialMediaRef = useRef(initialMedia)

  const getStream = useCallback(() => {
    if (!streamRef.current) streamRef.current = new MediaStream()
    return streamRef.current
  }, [])

  const initialAudioLive = Boolean(initialMedia?.audioEnabled && isTrackLive(initialMedia.audioTrack))
  const initialVideoLive = Boolean(initialMedia?.videoEnabled && isTrackLive(initialMedia.videoTrack))
  const initialWantedAudioRef = useRef(initialMedia ? initialAudioLive : getSavedMicEnabled())
  const initialWantedVideoRef = useRef(initialMedia ? initialVideoLive : getSavedCameraEnabled())

  const [displayName, setDisplayName] = useState(getSavedDisplayName)
  const [audio, setAudio] = useState(() =>
    initialMedia
      ? { status: 'ready', on: initialAudioLive, error: null }
      : initialWantedAudioRef.current
        ? { status: 'requesting', on: true, error: null }
        : { status: 'ready', on: false, error: null },
  )
  const [video, setVideo] = useState(() =>
    initialMedia
      ? { status: 'ready', on: initialVideoLive, error: null }
      : initialWantedVideoRef.current
        ? { status: 'requesting', on: true, error: null }
        : { status: 'ready', on: false, error: null },
  )
  const [selected, setSelected] = useState(() => ({
    cameraId: initialMedia?.devices?.cameraId || '',
    micId: initialMedia?.devices?.micId || '',
  }))
  const [devices, setDevices] = useState({ cameras: [], mics: [] })
  const [copied, setCopied] = useState(false)
  const [deepFilter, setDeepFilter] = useState(
    () => initialMedia?.deepFilterEnabled ?? getSavedDeepFilterEnabled(),
  )
  const deepFilterRef = useRef(deepFilter)
  useEffect(() => { deepFilterRef.current = deepFilter }, [deepFilter])

  const refreshDevices = useCallback(async ({ audioTrack, videoTrack } = {}) => {
    try {
      const all = (await navigator.mediaDevices?.enumerateDevices?.()) ?? []
      if (!aliveRef.current) return
      setDevices({
        cameras: all.filter((d) => d.kind === 'videoinput'),
        mics: all.filter((d) => d.kind === 'audioinput'),
      })
      const usedMicId = audioTrack?.getSettings?.()?.deviceId
      const usedCamId = videoTrack?.getSettings?.()?.deviceId
      if (usedMicId || usedCamId) {
        setSelected((prev) => ({
          micId: usedMicId ?? prev.micId,
          cameraId: usedCamId ?? prev.cameraId,
        }))
      }
    } catch {
      // enumerateDevices может быть недоступен в ограниченном окружении
    }
  }, [])

  const attachTrack = useCallback((kind, track) => {
    const stream = getStream()
    const old = stream.getTracks().find((t) => t.kind === kind)
    if (old && old !== track) {
      stream.removeTrack(old)
      old.stop()
    }
    if (!stream.getTracks().includes(track)) stream.addTrack(track)
    track.enabled = true
  }, [getStream])

  const acquire = useCallback(async (kind, deviceId, { ideal = false } = {}) => {
    const seq = ++acquireSeqRef.current[kind]
    const setState = kind === 'audio' ? setAudio : setVideo
    setState((s) => ({ ...s, status: 'requesting', error: null }))
    try {
      const constraints =
        kind === 'audio'
          ? { audio: buildAudioConstraints(deviceId, { ideal, deepFilter: deepFilterRef.current }) }
          : { video: buildVideoConstraints(deviceId, { ideal }) }
      const mediaStream = await navigator.mediaDevices.getUserMedia(constraints)
      const track = mediaStream.getTracks()[0]
      if (!aliveRef.current || seq !== acquireSeqRef.current[kind] || !track) {
        mediaStream.getTracks().forEach((t) => t.stop())
        return
      }

      attachTrack(kind, track)
      setState({ status: 'ready', on: true, error: null })
      await refreshDevices(kind === 'audio' ? { audioTrack: track } : { videoTrack: track })
    } catch (e) {
      if (!aliveRef.current || seq !== acquireSeqRef.current[kind]) return
      if (e.name === 'NotAllowedError') {
        setState({ status: 'denied', on: false, error: null })
      } else {
        setState({ status: 'error', on: false, error: `${e.name}: ${e.message}` })
      }
    }
  }, [attachTrack, refreshDevices])

  const acquireInitial = useCallback(async () => {
    const wantAudio = initialWantedAudioRef.current
    const wantVideo = initialWantedVideoRef.current

    if (!wantAudio && !wantVideo) {
      await refreshDevices()
      return
    }

    if (wantAudio && !wantVideo) {
      const micPerm = await queryPermissionState('microphone')
      if (!aliveRef.current) return
      if (micPerm === 'denied') {
        setAudio({ status: 'denied', on: false, error: null })
        return
      }
      await acquire('audio')
      return
    }

    if (!wantAudio && wantVideo) {
      const camPerm = await queryPermissionState('camera')
      if (!aliveRef.current) return
      if (camPerm === 'denied') {
        setVideo({ status: 'denied', on: false, error: null })
        return
      }
      await acquire('video')
      return
    }

    const [micPerm, camPerm] = await Promise.all([
      queryPermissionState('microphone'),
      queryPermissionState('camera'),
    ])
    if (!aliveRef.current) return

    const micDenied = micPerm === 'denied'
    const camDenied = camPerm === 'denied'
    if (micDenied && camDenied) {
      setAudio({ status: 'denied', on: false, error: null })
      setVideo({ status: 'denied', on: false, error: null })
      return
    }
    if (micDenied) {
      setAudio({ status: 'denied', on: false, error: null })
      await acquire('video')
      return
    }
    if (camDenied) {
      setVideo({ status: 'denied', on: false, error: null })
      await acquire('audio')
      return
    }

    // запрашиваем микрофон и камеру одним вызовом, чтобы браузер не показывал два промпта подряд
    const audioSeq = ++acquireSeqRef.current.audio
    const videoSeq = ++acquireSeqRef.current.video
    setAudio((s) => ({ ...s, status: 'requesting', error: null }))
    setVideo((s) => ({ ...s, status: 'requesting', error: null }))
    try {
      const mediaStream = await navigator.mediaDevices.getUserMedia({
        audio: buildAudioConstraints('', { deepFilter: deepFilterRef.current }),
        video: true,
      })
      if (!aliveRef.current) {
        mediaStream.getTracks().forEach((t) => t.stop())
        return
      }
      const audioTrack = mediaStream.getAudioTracks()[0] ?? null
      const videoTrack = mediaStream.getVideoTracks()[0] ?? null
      let acceptedAudio = null
      let acceptedVideo = null

      if (audioTrack) {
        if (audioSeq === acquireSeqRef.current.audio) {
          attachTrack('audio', audioTrack)
          setAudio({ status: 'ready', on: true, error: null })
          acceptedAudio = audioTrack
        } else {
          audioTrack.stop()
        }
      } else if (audioSeq === acquireSeqRef.current.audio) {
        setAudio({ status: 'error', on: false, error: 'Микрофон не найден' })
      }

      if (videoTrack) {
        if (videoSeq === acquireSeqRef.current.video) {
          attachTrack('video', videoTrack)
          setVideo({ status: 'ready', on: true, error: null })
          acceptedVideo = videoTrack
        } else {
          videoTrack.stop()
        }
      } else if (videoSeq === acquireSeqRef.current.video) {
        setVideo({ status: 'error', on: false, error: 'Камера не найдена' })
      }

      if (acceptedAudio || acceptedVideo) {
        await refreshDevices({ audioTrack: acceptedAudio, videoTrack: acceptedVideo })
      }
    } catch (e) {
      if (!aliveRef.current) return
      if (e.name === 'NotAllowedError') {
        if (audioSeq === acquireSeqRef.current.audio) {
          setAudio({ status: 'denied', on: false, error: null })
        }
        if (videoSeq === acquireSeqRef.current.video) {
          setVideo({ status: 'denied', on: false, error: null })
        }
        return
      }
      // если одно из устройств отсутствует или занято — пробуем получить их по отдельности
      if (audioSeq === acquireSeqRef.current.audio) acquire('audio')
      if (videoSeq === acquireSeqRef.current.video) acquire('video')
    }
  }, [acquire, attachTrack, refreshDevices])

  useEffect(() => {
    aliveRef.current = true
    const init = initialMediaRef.current
    if (init) {
      // возврат из комнаты: переиспользуем живые треки без повторного getUserMedia
      const audioTrack = init.audioEnabled && isTrackLive(init.audioTrack) ? init.audioTrack : null
      const videoTrack = init.videoEnabled && isTrackLive(init.videoTrack) ? init.videoTrack : null
      if (audioTrack) attachTrack('audio', audioTrack)
      if (videoTrack) attachTrack('video', videoTrack)
      refreshDevices({ audioTrack, videoTrack })
    } else {
      getStream()
      acquireInitial()
    }
    return () => {
      aliveRef.current = false
      if (!handedOffRef.current && streamRef.current) {
        for (const t of streamRef.current.getTracks()) {
          streamRef.current.removeTrack(t)
          t.stop()
        }
      }
    }
  }, [acquireInitial, attachTrack, getStream, refreshDevices])

  const isVideoLive = video.status === 'ready' && video.on
  const isAudioLive = audio.status === 'ready' && audio.on

  useEffect(() => {
    if (!videoRef.current) return
    // снимаем srcObject при выключении камеры, чтобы освободить ссылку на остановленный трек
    videoRef.current.srcObject = isVideoLive ? streamRef.current : null
  }, [isVideoLive, selected.cameraId])

  function toggle(kind) {
    const isAudio = kind === 'audio'
    const state = isAudio ? audio : video
    const setState = isAudio ? setAudio : setVideo
    if (state.status === 'requesting') return
    if (state.on) {
      // отменяем незавершённый захват и останавливаем трек, чтобы физически выключить камеру/микрофон
      acquireSeqRef.current[kind] += 1
      const stream = streamRef.current
      const track = stream?.getTracks().find((t) => t.kind === kind)
      if (track) {
        stream.removeTrack(track)
        track.stop()
      }
      if (isAudio) setSavedMicEnabled(false)
      else setSavedCameraEnabled(false)
      setState({ status: 'ready', on: false, error: null })
    } else {
      if (isAudio) setSavedMicEnabled(true)
      else setSavedCameraEnabled(true)
      const deviceId = isAudio ? selected.micId : selected.cameraId
      acquire(kind, deviceId, { ideal: true })
    }
  }

  function handleDeviceChange(kind, deviceId) {
    setSelected((prev) =>
      kind === 'video' ? { ...prev, cameraId: deviceId } : { ...prev, micId: deviceId },
    )
    const isOn = kind === 'audio' ? audio.on : video.on
    if (isOn) {
      acquire(kind, deviceId)
    }
  }

  function handleCopyRoomId() {
    navigator.clipboard?.writeText(window.location.href).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }).catch(() => {})
  }

  function handleDeepFilterChange(e) {
    const nextVal = e.target.checked
    setDeepFilter(nextVal)
    deepFilterRef.current = nextVal
    setSavedDeepFilterEnabled(nextVal)
    const audioTrack = streamRef.current?.getAudioTracks()[0]
    if (audioTrack && typeof audioTrack.applyConstraints === 'function') {
      audioTrack.applyConstraints({ noiseSuppression: !nextVal }).catch(() => {})
    }
  }

  function handleJoin() {
    const name = displayName.trim()
    if (name) saveDisplayName(name)
    const stream = getStream()
    handedOffRef.current = true
    onJoin({
      roomId,
      displayName: name || DEFAULT_NAME,
      stream,
      audioEnabled: stream.getAudioTracks().some(isTrackLive) && audio.on,
      videoEnabled: stream.getVideoTracks().some(isTrackLive) && video.on,
      deepFilterEnabled: deepFilter,
      devices: { ...selected },
    })
  }

  function handleGoHome() {
    if (onGoHome) {
      onGoHome()
      return
    }
    window.location?.assign?.('/')
  }

  return (
    <div className="prejoin-layout">
      <header className="prejoin-topbar">
        <div className="prejoin-topbar-left">
          <button
            type="button"
            className="prejoin-home-btn"
            onClick={handleGoHome}
            title="Вернуться на главную"
          >
            <ChevronLeftIcon size={16} />
            <span>На главную</span>
          </button>
          <span className="prejoin-topbar-sep" aria-hidden="true" />
          <div className="prejoin-brand">
            <CatLogo size={28} interactive={false} />
            <span>PettyConf</span>
          </div>
        </div>
        <ThemeToggle />
      </header>

      <main className="prejoin-card-container">
        <section className="prejoin-stage">
          <div className="prejoin-preview-box">
            <video
              ref={videoRef}
              autoPlay
              playsInline
              muted
              className={`preview-video ${isVideoLive ? 'visible' : 'hidden'}`}
            />

            {!isVideoLive && (
              <div className="preview-fallback">
                <div className="fallback-avatar">
                  {(displayName.trim() || DEFAULT_NAME)[0].toUpperCase()}
                </div>
                <span className="fallback-text">
                  {video.status === 'requesting'
                    ? 'Запрашиваем камеру…'
                    : video.status === 'denied'
                      ? 'Доступ к камере запрещён'
                      : 'Камера выключена'}
                </span>
                {video.status === 'denied' && (
                  <button type="button" className="btn-retry" onClick={() => acquire('video')}>
                    Повторить
                  </button>
                )}
              </div>
            )}

            <div className="preview-quick-controls">
              <button
                type="button"
                className={`quick-ctl-btn ${isAudioLive ? 'active' : 'muted'}`}
                onClick={() => toggle('audio')}
                disabled={audio.status === 'requesting'}
                title={isAudioLive ? 'Выключить микрофон' : 'Включить микрофон'}
              >
                {isAudioLive ? <MicIcon size={20} /> : <MicOffIcon size={20} />}
              </button>
              <button
                type="button"
                className={`quick-ctl-btn ${isVideoLive ? 'active' : 'muted'}`}
                onClick={() => toggle('video')}
                disabled={video.status === 'requesting'}
                title={isVideoLive ? 'Выключить камеру' : 'Включить камеру'}
              >
                {isVideoLive ? <VideoIcon size={20} /> : <VideoOffIcon size={20} />}
              </button>
            </div>
          </div>
        </section>

        <aside className="prejoin-form-panel">
          <div className="form-panel-header">
            <h2>Вход во встречу</h2>
            <button
              type="button"
              className={`room-id-pill${copied ? ' is-copied' : ''}`}
              onClick={handleCopyRoomId}
              title="Скопировать ссылку на встречу"
            >
              {copied ? <CheckIcon size={14} className="copied-icon" /> : <CopyIcon size={14} />}
              <span>{copied ? 'Ссылка скопирована' : roomId.slice(0, 8)}</span>
            </button>
          </div>

          <label>
            Ваше имя
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && handleJoin()}
              placeholder="Гость"
              autoFocus
              maxLength={64}
            />
          </label>

          <label>
            Микрофон
            <select
              value={selected.micId}
              disabled={audio.status === 'requesting' || (devices.mics.length === 0 && audio.status !== 'ready')}
              onChange={(e) => handleDeviceChange('audio', e.target.value)}
            >
              {devices.mics.length === 0 ? (
                <option value="">{audio.status === 'ready' ? 'По умолчанию' : 'Не найден'}</option>
              ) : (
                devices.mics.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || 'Микрофон'}
                  </option>
                ))
              )}
            </select>
          </label>

          <label className="checkbox-setting">
            <input
              type="checkbox"
              checked={deepFilter}
              onChange={handleDeepFilterChange}
            />
            <span className="checkbox-setting-label">
              <span>Шумоподавление DeepFilterNet</span>
            </span>
          </label>

          <label>
            Камера
            <select
              value={selected.cameraId}
              disabled={video.status === 'requesting' || (devices.cameras.length === 0 && video.status !== 'ready')}
              onChange={(e) => handleDeviceChange('video', e.target.value)}
            >
              {devices.cameras.length === 0 ? (
                <option value="">{video.status === 'ready' ? 'По умолчанию' : 'Не найдена'}</option>
              ) : (
                devices.cameras.map((d) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || 'Камера'}
                  </option>
                ))
              )}
            </select>
          </label>

          {audio.status === 'denied' && (
            <div className="permission-alert">
              <span>Доступ к микрофону запрещён в настройках браузера.</span>
              <button type="button" className="btn-link" onClick={() => acquire('audio')}>
                Повторить
              </button>
            </div>
          )}

          <button type="button" className="primary btn-join-room" onClick={handleJoin}>
            Присоединиться
          </button>
        </aside>
      </main>
    </div>
  )
}
