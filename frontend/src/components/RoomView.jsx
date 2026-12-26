import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRoom } from '../room/useRoom.js'
import { useAudioActivity } from '../room/useAudioActivity.js'
import {
  createAudioSinkController,
  isAutoplayBlocked,
  subscribeAutoplayBlocked,
  unlockAutoplayAudio,
} from '../audio/audioSink.js'
import { useTheme } from '../theme.js'
import { useBackNavigation } from '../hooks/useBackNavigation.js'
import {
  getSavedChatOpen,
  setSavedCameraEnabled,
  setSavedChatOpen,
  setSavedMicEnabled,
} from '../preferences.js'
import CatLogo from './CatLogo.jsx'
import ChatPanel from './ChatPanel.jsx'
import SettingsModal from './SettingsModal.jsx'
import {
  AlertCircleIcon,
  ChatIcon,
  CloseIcon,
  LeaveIcon,
  MicIcon,
  MicOffIcon,
  VideoIcon,
  VideoOffIcon,
  ScreenShareIcon,
  ScreenShareOffIcon,
  CopyIcon,
  CheckIcon,
  UsersIcon,
  PlayIcon,
  VolumeIcon,
  VolumeOffIcon,
  MaximizeIcon,
  MinimizeIcon,
  SettingsIcon,
} from './icons.jsx'

function SpotlightStage({ children, aspectRatio }) {
  const stageRef = useRef(null)
  const [stageBounds, setStageBounds] = useState({ width: 0, height: 0 })

  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    const update = () => {
      const rect = el.getBoundingClientRect()
      setStageBounds({ width: rect.width, height: rect.height })
    }
    update()
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const fittedStyle = useMemo(() => {
    if (!stageBounds.width || !stageBounds.height) return undefined
    const maxW = Math.max(100, stageBounds.width)
    const maxH = Math.max(100, stageBounds.height)

    let ratio = 16 / 9
    if (aspectRatio && typeof aspectRatio === 'string' && aspectRatio.includes('/')) {
      const [w, h] = aspectRatio.split('/').map(Number)
      if (w > 0 && h > 0) ratio = w / h
    }

    let width = maxW
    let height = width / ratio

    if (height > maxH) {
      height = maxH
      width = height * ratio
    }

    return {
      width: `${Math.round(width)}px`,
      height: `${Math.round(height)}px`,
      aspectRatio: `${ratio}`,
    }
  }, [stageBounds, aspectRatio])

  return (
    <div className="spotlight-stage" ref={stageRef}>
      {children(fittedStyle)}
    </div>
  )
}

function VideoTile({
  track,
  label,
  muted,
  userMuted,
  fallbackInitial,
  detached,
  isLocal,
  speaking,
  isScreen,
  isFocused,
  isThumbnail,
  onClick,
  onContextMenu,
  onFullscreen,
  fittedStyle,
  onAspectRatioChange,
  children,
}) {
  const ref = useRef(null)
  const stream = useMemo(() => (track ? new MediaStream([track]) : null), [track])
  const [aspectRatio, setAspectRatio] = useState(null)

  useEffect(() => {
    if (ref.current) ref.current.srcObject = stream
  }, [stream])

  const updateAspectRatio = useCallback(() => {
    const el = ref.current
    if (el && el.videoWidth > 0 && el.videoHeight > 0) {
      const ratio = `${el.videoWidth} / ${el.videoHeight}`
      setAspectRatio(ratio)
      onAspectRatioChange?.(ratio)
    }
  }, [onAspectRatioChange])

  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.addEventListener('loadedmetadata', updateAspectRatio)
    el.addEventListener('resize', updateAspectRatio)
    updateAspectRatio()
    return () => {
      el.removeEventListener('loadedmetadata', updateAspectRatio)
      el.removeEventListener('resize', updateAspectRatio)
    }
  }, [stream, updateAspectRatio])

  const dynamicStyle = isFocused
    ? fittedStyle || (aspectRatio ? { aspectRatio } : undefined)
    : undefined

  return (
    <div
      className={`video-tile${stream ? ' has-video' : ' no-video'}${detached ? ' detached' : ''}${isLocal ? ' is-local' : ''}${speaking ? ' is-speaking' : ''}${isScreen ? ' is-screen-tile' : ''}${isFocused ? ' is-focused' : ''}${isThumbnail ? ' is-thumbnail' : ''}`}
      onClick={onClick}
      onContextMenu={onContextMenu}
      role={onClick ? 'button' : undefined}
      tabIndex={onClick ? 0 : undefined}
      onKeyDown={(e) => {
        if (onClick && (e.key === 'Enter' || e.key === ' ')) {
          e.preventDefault()
          onClick()
        }
      }}
      title={isFocused ? 'Нажмите, чтобы свернуть' : 'Нажмите, чтобы развернуть'}
      style={dynamicStyle}
    >
      {stream ? (
        <video
          ref={ref}
          autoPlay
          playsInline
          muted={isLocal}
          className={`tile-video-element${isScreen ? ' is-screen' : ''}`}
          onLoadedMetadata={updateAspectRatio}
          onResize={updateAspectRatio}
        />
      ) : (
        <div className="tile-avatar-wrapper">
          <div className="tile-avatar-circle">
            {fallbackInitial || '?'}
          </div>
        </div>
      )}

      {detached && (
        <div className="tile-detached-overlay">
          <div className="mini-spinner" />
          <span>Переподключение…</span>
        </div>
      )}

      {(children || (onFullscreen && !isThumbnail)) && (
        <div className="tile-top-actions">
          {children}
          {onFullscreen && !isThumbnail && (
            <button
              type="button"
              className="tile-fullscreen-btn"
              onClick={(e) => {
                e.stopPropagation()
                onFullscreen()
              }}
              title="Открыть на весь экран"
              aria-label="Открыть на весь экран"
            >
              <MaximizeIcon size={15} />
            </button>
          )}
        </div>
      )}

      <div className="tile-info-badge">
        {muted && <MicOffIcon size={14} className="badge-muted-icon" />}
        {userMuted && (
          <VolumeOffIcon
            size={14}
            className="badge-user-muted-icon"
            title="Вы заглушили этот звук"
          />
        )}
        <span className="badge-name">{label}</span>
      </div>
    </div>
  )
}

function AudioSink({ track, volume = 100, muted = false }) {
  const ref = useRef(null)
  const sinkRef = useRef(null)
  const levelRef = useRef({ volume, muted })

  useEffect(() => {
    levelRef.current = { volume, muted }
    sinkRef.current?.setLevel({ volume, muted })
  }, [volume, muted])

  useEffect(() => {
    const el = ref.current
    if (!el || !track) return
    const ctrl = createAudioSinkController(el, track)
    sinkRef.current = ctrl
    ctrl.setLevel(levelRef.current)
    ctrl.start()
    return () => {
      sinkRef.current = null
      ctrl.destroy()
    }
  }, [track])

  if (!track) return null
  return <audio ref={ref} autoPlay />
}

function TileLightbox({
  track,
  label,
  muted,
  fallbackInitial,
  isScreen,
  onStopWatch,
  onClose,
}) {
  const videoRef = useRef(null)
  const stream = useMemo(() => (track ? new MediaStream([track]) : null), [track])

  useEffect(() => {
    if (videoRef.current) videoRef.current.srcObject = stream
  }, [stream])

  useEffect(() => {
    if (typeof window?.addEventListener !== 'function') return undefined
    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault?.()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [onClose])

  return (
    <div
      className="tile-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Полноэкранный просмотр"
    >
      <header className="tile-lightbox-header">
        <div className="tile-lightbox-meta">
          <span className="tile-lightbox-title" title={label}>{label}</span>
          {muted && <MicOffIcon size={14} className="badge-muted-icon" />}
        </div>

        <div className="tile-lightbox-actions">
          {onStopWatch && (
            <button
              type="button"
              className="tile-lightbox-stop-btn"
              onClick={onStopWatch}
              title="Прекратить просмотр трансляции"
            >
              Прекратить просмотр
            </button>
          )}
          <button
            type="button"
            className="chat-lightbox-btn"
            onClick={onClose}
            title="Закрыть просмотр"
            aria-label="Закрыть просмотр"
          >
            <CloseIcon size={18} />
          </button>
        </div>
      </header>

      <div className="tile-lightbox-stage" onClick={onClose}>
        {stream ? (
          <video
            ref={videoRef}
            autoPlay
            playsInline
            muted
            className={`tile-lightbox-video${isScreen ? ' is-screen' : ''}`}
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <div
            className="tile-lightbox-avatar"
            onClick={(e) => e.stopPropagation()}
          >
            {fallbackInitial || '?'}
          </div>
        )}
      </div>
    </div>
  )
}

function RemotePeerTile({
  peer,
  isThumbnail,
  isFocused,
  onFocus,
  onFullscreen,
  onContextMenu,
  userMuted,
  fittedStyle,
  onAspectRatioChange,
}) {
  const audioTrack = peer.tracks['webcam:audio']
  const isSpeaking = useAudioActivity(audioTrack, Boolean(audioTrack))

  return (
    <VideoTile
      track={peer.tracks['webcam:video']}
      muted={!audioTrack}
      userMuted={userMuted}
      label={peer.displayName}
      fallbackInitial={(peer.displayName || '?')[0].toUpperCase()}
      detached={Boolean(peer.detached)}
      isLocal={false}
      speaking={isSpeaking}
      isThumbnail={isThumbnail}
      isFocused={isFocused}
      onClick={onFocus}
      onFullscreen={onFullscreen}
      onContextMenu={onContextMenu}
      fittedStyle={fittedStyle}
      onAspectRatioChange={onAspectRatioChange}
    />
  )
}

function RemoteScreenTile({
  peer,
  isThumbnail,
  isFocused,
  onFocus,
  onFullscreen,
  isWatching,
  onWatch,
  onStopWatch,
  onContextMenu,
  fittedStyle,
  onAspectRatioChange,
}) {
  if (!isWatching) {
    return (
      <div
        className={`video-tile is-screen-tile stream-placeholder${isFocused ? ' is-focused' : ''}${isThumbnail ? ' is-thumbnail' : ''}`}
        onClick={onFocus}
        onContextMenu={onContextMenu}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            onFocus()
          }
        }}
        title="Нажмите, чтобы развернуть"
        style={isFocused ? fittedStyle : undefined}
      >
        {onFullscreen && !isThumbnail && (
          <div className="tile-top-actions">
            <button
              type="button"
              className="tile-fullscreen-btn"
              onClick={(e) => {
                e.stopPropagation()
                onFullscreen()
              }}
              title="Открыть на весь экран"
              aria-label="Открыть на весь экран"
            >
              <MaximizeIcon size={15} />
            </button>
          </div>
        )}
        <div className="stream-placeholder-content">
          <div className="stream-placeholder-icon-wrap">
            <ScreenShareIcon size={isThumbnail ? 18 : 26} />
          </div>
          {!isThumbnail && (
            <div className="stream-placeholder-text">
              <span className="stream-live-pill">
                <span className="stream-live-dot" aria-hidden="true" />
                <span>Эфир</span>
              </span>
              <span className="stream-placeholder-author">{peer.displayName}</span>
              <span className="stream-placeholder-sub">ведёт трансляцию</span>
            </div>
          )}
          <button
            type="button"
            className="stream-watch-btn"
            onClick={(e) => {
              e.stopPropagation()
              onWatch()
            }}
          >
            <PlayIcon size={12} />
            <span>{isThumbnail ? 'Смотреть' : 'Смотреть стрим'}</span>
          </button>
        </div>
        <div className="tile-info-badge">
          <ScreenShareIcon size={13} className="badge-screen-icon" />
          <span className="badge-name">{peer.displayName} · Экран</span>
        </div>
      </div>
    )
  }

  return (
    <VideoTile
      track={peer.tracks['screen:video']}
      label={`${peer.displayName} · Экран`}
      fallbackInitial="Э"
      isLocal={false}
      speaking={false}
      isScreen={true}
      isThumbnail={isThumbnail}
      isFocused={isFocused}
      onClick={onFocus}
      onFullscreen={onFullscreen}
      onContextMenu={onContextMenu}
      fittedStyle={fittedStyle}
      onAspectRatioChange={onAspectRatioChange}
    >
      <button
        type="button"
        className="stream-stop-watch-btn"
        onClick={(e) => {
          e.stopPropagation()
          onStopWatch()
        }}
        title="Прекратить просмотр трансляции"
      >
        Прекратить просмотр
      </button>
    </VideoTile>
  )
}

function TileContextMenu({
  menu,
  onClose,
  volume,
  isMuted,
  onVolumeChange,
  onToggleMute,
  isFocused,
  onToggleFocus,
  onOpenFullscreen,
  isWatching,
  onWatch,
  onStopWatch,
  audioEnabled,
  videoEnabled,
  toggleAudio,
  toggleVideo,
}) {
  const menuRef = useRef(null)

  useEffect(() => {
    function handlePointerDown(e) {
      if (menuRef.current && !menuRef.current.contains(e.target)) {
        onClose()
      }
    }
    function handleKeyDown(e) {
      if (e.key === 'Escape') onClose()
    }
    function handleScrollOrResize() {
      onClose()
    }

    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleScrollOrResize)
    window.addEventListener('scroll', handleScrollOrResize, true)

    return () => {
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleScrollOrResize)
      window.removeEventListener('scroll', handleScrollOrResize, true)
    }
  }, [onClose])

  if (!menu) return null

  const isLocal = menu.type === 'me'
  const isLocalScreen = menu.type === 'screen-local'
  const currentVolume = isMuted ? 0 : volume
  const fillPercent = currentVolume / 2

  return (
    <div
      ref={menuRef}
      className="tile-context-menu"
      style={{ left: `${menu.x}px`, top: `${menu.y}px` }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="menu-header">
        <span className="menu-header-name" title={menu.label}>
          {menu.label}
        </span>
      </div>

      <div className="menu-divider" />

      {isLocal ? (
        <div className="menu-actions">
          <button
            type="button"
            className="menu-item-btn"
            onClick={() => {
              toggleAudio()
              onClose()
            }}
          >
            {audioEnabled ? <MicOffIcon size={16} /> : <MicIcon size={16} />}
            <span>{audioEnabled ? 'Выключить микрофон' : 'Включить микрофон'}</span>
          </button>
          <button
            type="button"
            className="menu-item-btn"
            onClick={() => {
              toggleVideo()
              onClose()
            }}
          >
            {videoEnabled ? <VideoOffIcon size={16} /> : <VideoIcon size={16} />}
            <span>{videoEnabled ? 'Выключить камеру' : 'Включить камеру'}</span>
          </button>
        </div>
      ) : isLocalScreen ? null : menu.type === 'remote-screen' ? (
        <div className="menu-actions">
          {isWatching ? (
            <button
              type="button"
              className="menu-item-btn danger-text"
              onClick={() => {
                onStopWatch()
                onClose()
              }}
            >
              <ScreenShareIcon size={16} />
              <span>Прекратить просмотр</span>
            </button>
          ) : (
            <button
              type="button"
              className="menu-item-btn accent-text"
              onClick={() => {
                onWatch()
                onClose()
              }}
            >
              <PlayIcon size={16} />
              <span>Смотреть стрим</span>
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="menu-volume-section">
            <div className="menu-volume-header">
              <span className="menu-section-label">Громкость</span>
              <span className="menu-volume-value">{currentVolume}%</span>
            </div>
            <div className="menu-slider-row">
              <input
                type="range"
                min="0"
                max="200"
                value={currentVolume}
                onChange={(e) => onVolumeChange(Number(e.target.value))}
                className="menu-volume-slider"
                style={{
                  background:
                    fillPercent <= 0
                      ? 'var(--border)'
                      : fillPercent >= 100
                        ? 'var(--accent)'
                        : `linear-gradient(to right, var(--accent) 0%, var(--accent) ${fillPercent}%, var(--border) ${fillPercent}%, var(--border) 100%) no-repeat`,
                  backgroundRepeat: 'no-repeat',
                  backgroundSize: '100% 100%',
                }}
              />
            </div>
          </div>

          <div className="menu-actions">
            <button
              type="button"
              className={`menu-item-btn${isMuted ? ' active-danger' : ''}`}
              onClick={() => onToggleMute()}
            >
              {isMuted ? <VolumeIcon size={16} /> : <VolumeOffIcon size={16} />}
              <span>{isMuted ? 'Включить звук' : 'Заглушить'}</span>
            </button>
          </div>
        </>
      )}

      <div className="menu-divider" />

      <div className="menu-actions">
        <button
          type="button"
          className="menu-item-btn"
          onClick={() => {
            onToggleFocus()
            onClose()
          }}
        >
          {isFocused ? <MinimizeIcon size={16} /> : <MaximizeIcon size={16} />}
          <span>{isFocused ? 'Свернуть' : 'Развернуть'}</span>
        </button>
        {onOpenFullscreen && (
          <button
            type="button"
            className="menu-item-btn"
            onClick={() => {
              onOpenFullscreen()
              onClose()
            }}
          >
            <MaximizeIcon size={16} />
            <span>На весь экран</span>
          </button>
        )}
      </div>
    </div>
  )
}

export default function RoomView({ session, onLeave }) {
  const {
    phase,
    error,
    remotePeers,
    watchedScreens,
    watchScreen,
    unwatchScreen,
    audioEnabled,
    videoEnabled,
    localVideoTrack,
    localAudioTrack,
    screenEnabled,
    localScreenTrack,
    supportsScreenShare,
    deepFilterEnabled,
    toggleDeepFilter,
    attenuationDb,
    setAttenuationDb,
    selectedDevices,
    changeAudioDevice,
    changeVideoDevice,
    toggleAudio,
    toggleVideo,
    toggleScreenShare,
    detachMediaForPreJoin,
    chatMessages = [],
    chatUnreadCount = 0,
    chatError = null,
    chatSending = false,
    chatClosed = false,
    myPeerId = '',
    sendChatMessage = async () => {},
    deleteChatMessage = async () => {},
    setChatOpen: syncRoomChatOpen = () => {},
    markChatRead = () => {},
  } = useRoom({ session })

  const handleToggleAudio = useCallback(() => {
    setSavedMicEnabled(!audioEnabled)
    toggleAudio()
  }, [audioEnabled, toggleAudio])

  const handleToggleVideo = useCallback(() => {
    setSavedCameraEnabled(!videoEnabled)
    toggleVideo()
  }, [videoEnabled, toggleVideo])

  const handleLeave = useCallback(() => {
    onLeave(detachMediaForPreJoin?.())
  }, [onLeave, detachMediaForPreJoin])

  const { theme, setTheme } = useTheme()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [chatOpen, setChatOpenLocal] = useState(() => getSavedChatOpen())
  const chatBackRef = useRef(null)

  useEffect(() => {
    syncRoomChatOpen(chatOpen)
    if (chatOpen) markChatRead()
  }, [chatOpen, syncRoomChatOpen, markChatRead])

  const handleToggleChat = useCallback(() => {
    setChatOpenLocal((prev) => {
      const next = !prev
      setSavedChatOpen(next)
      syncRoomChatOpen(next)
      if (next) markChatRead()
      return next
    })
  }, [syncRoomChatOpen, markChatRead])

  const handleCloseChat = useCallback(() => {
    setChatOpenLocal(false)
    setSavedChatOpen(false)
    syncRoomChatOpen(false)
  }, [syncRoomChatOpen])

  const joined = phase === 'joined'
  const [copied, setCopied] = useState(false)
  const [focusedTileId, setFocusedTileId] = useState(null)
  const [focusedAspectRatio, setFocusedAspectRatio] = useState(null)
  const [fullscreenTileId, setFullscreenTileId] = useState(null)
  const [contextMenu, setContextMenu] = useState(null)
  const [volumeMap, setVolumeMap] = useState({})
  const [mutedMap, setMutedMap] = useState({})
  const [autoplayBlocked, setAutoplayBlocked] = useState(isAutoplayBlocked)
  const localSpeaking = useAudioActivity(localAudioTrack, audioEnabled)

  useEffect(() => {
    setAutoplayBlocked(isAutoplayBlocked())
    return subscribeAutoplayBlocked(setAutoplayBlocked)
  }, [])

  useEffect(() => {
    if (!autoplayBlocked) return
    window.addEventListener('pointerdown', unlockAutoplayAudio, { passive: true })
    window.addEventListener('keydown', unlockAutoplayAudio, { passive: true })
    return () => {
      window.removeEventListener('pointerdown', unlockAutoplayAudio)
      window.removeEventListener('keydown', unlockAutoplayAudio)
    }
  }, [autoplayBlocked])

  useEffect(() => {
    setFocusedAspectRatio(null)
  }, [focusedTileId])

  const getVolume = useCallback(
    (id) => (volumeMap[id] !== undefined ? volumeMap[id] : 100),
    [volumeMap],
  )
  const isMuted = useCallback((id) => Boolean(mutedMap[id]), [mutedMap])

  const setVolume = useCallback((id, val) => {
    setVolumeMap((prev) => ({ ...prev, [id]: val }))
    if (val > 0) {
      setMutedMap((prev) => (prev[id] ? { ...prev, [id]: false } : prev))
    }
  }, [])

  const toggleMute = useCallback((id) => {
    setMutedMap((prev) => ({ ...prev, [id]: !prev[id] }))
  }, [])

  const handleContextMenu = useCallback((e, targetInfo) => {
    e.preventDefault()
    e.stopPropagation()
    const menuWidth = 240
    const menuHeight = 220
    const x = Math.max(12, Math.min(window.innerWidth - menuWidth - 12, e.clientX || 12))
    const y = Math.max(12, Math.min(window.innerHeight - menuHeight - 12, e.clientY || 12))
    setContextMenu({ x, y, ...targetInfo })
  }, [])

  const [showReconnectOverlay, setShowReconnectOverlay] = useState(false)
  useEffect(() => {
    if (phase !== 'reconnecting') {
      setShowReconnectOverlay(false)
      return
    }
    const timer = setTimeout(() => setShowReconnectOverlay(true), 1200)
    return () => clearTimeout(timer)
  }, [phase])

  function copyMeetingLink() {
    navigator.clipboard?.writeText(window.location.href).then(() => {
      setCopied(true)
      setTimeout(() => setCopied(false), 2000)
    }).catch(() => {})
  }

  const tileIds = useMemo(() => [
    'me',
    ...(screenEnabled && localScreenTrack ? ['screen-local'] : []),
    ...remotePeers.flatMap((p) => [
      p.id,
      ...(p.screenProducerId || p.tracks['screen:video'] ? [`${p.id}-screen`] : []),
    ]),
  ], [screenEnabled, localScreenTrack, remotePeers])

  const activeFocusedId = tileIds.includes(focusedTileId) ? focusedTileId : null
  const activeFullscreenId = tileIds.includes(fullscreenTileId) ? fullscreenTileId : null

  const handleBackNavigation = useCallback(() => {
    if (chatBackRef.current?.()) return true
    if (activeFullscreenId) {
      setFullscreenTileId(null)
      return true
    }
    if (contextMenu) {
      setContextMenu(null)
      return true
    }
    if (settingsOpen) {
      setSettingsOpen(false)
      return true
    }
    if (chatOpen) {
      handleCloseChat()
      return true
    }
    if (activeFocusedId) {
      setFocusedTileId(null)
      return true
    }
    handleLeave()
    return false
  }, [activeFullscreenId, contextMenu, settingsOpen, chatOpen, activeFocusedId, handleCloseChat, handleLeave])

  useBackNavigation({ enabled: true, onBack: handleBackNavigation })

  const openTileFullscreen = useCallback((id) => {
    if (id.endsWith('-screen')) {
      const peerId = id.slice(0, -7)
      if (!watchedScreens.has(peerId)) {
        watchScreen(peerId)
      }
    }
    setFullscreenTileId(id)
    setContextMenu(null)
  }, [watchedScreens, watchScreen])

  const fullscreenTileData = useMemo(() => {
    if (!activeFullscreenId) return null
    if (activeFullscreenId === 'me') {
      return {
        track: videoEnabled ? localVideoTrack : null,
        label: `${session.displayName} (Вы)`,
        muted: !audioEnabled,
        fallbackInitial: (session.displayName || 'Я')[0].toUpperCase(),
        isScreen: false,
        onStopWatch: null,
      }
    }
    if (activeFullscreenId === 'screen-local') {
      return {
        track: localScreenTrack,
        label: `${session.displayName} · Экран (Вы)`,
        muted: false,
        fallbackInitial: 'Э',
        isScreen: true,
        onStopWatch: null,
      }
    }
    if (activeFullscreenId.endsWith('-screen')) {
      const peerId = activeFullscreenId.slice(0, -7)
      const peer = remotePeers.find((p) => p.id === peerId)
      if (!peer) return null
      return {
        track: peer.tracks['screen:video'],
        label: `${peer.displayName} · Экран`,
        muted: false,
        fallbackInitial: 'Э',
        isScreen: true,
        onStopWatch: () => {
          unwatchScreen(peerId)
          setFullscreenTileId(null)
        },
      }
    }
    const peer = remotePeers.find((p) => p.id === activeFullscreenId)
    if (!peer) return null
    return {
      track: peer.tracks['webcam:video'],
      label: peer.displayName,
      muted: !peer.tracks['webcam:audio'],
      fallbackInitial: (peer.displayName || '?')[0].toUpperCase(),
      isScreen: false,
      onStopWatch: null,
    }
  }, [
    activeFullscreenId,
    videoEnabled,
    localVideoTrack,
    audioEnabled,
    session.displayName,
    localScreenTrack,
    remotePeers,
    unwatchScreen,
  ])

  const totalTiles = tileIds.length

  function renderTile(id, { isThumbnail, isFocused, fittedStyle }) {
    const handleToggle = () => {
      setFocusedTileId((prev) => (prev === id ? null : id))
    }
    const handleFullscreen = () => openTileFullscreen(id)

    if (id === 'me') {
      return (
        <VideoTile
          key="me"
          track={videoEnabled ? localVideoTrack : null}
          muted={!audioEnabled}
          label={`${session.displayName} (Вы)`}
          fallbackInitial={(session.displayName || 'Я')[0].toUpperCase()}
          isLocal={true}
          speaking={localSpeaking}
          isThumbnail={isThumbnail}
          isFocused={isFocused}
          fittedStyle={fittedStyle}
          onAspectRatioChange={isFocused ? setFocusedAspectRatio : undefined}
          onClick={handleToggle}
          onFullscreen={handleFullscreen}
          onContextMenu={(e) =>
            handleContextMenu(e, {
              id: 'me',
              type: 'me',
              label: `${session.displayName} (Вы)`,
            })
          }
        />
      )
    }

    if (id === 'screen-local') {
      return (
        <VideoTile
          key="screen-local"
          track={localScreenTrack}
          label={`${session.displayName} · Экран (Вы)`}
          fallbackInitial="Э"
          isLocal={false}
          speaking={false}
          isScreen={true}
          isThumbnail={isThumbnail}
          isFocused={isFocused}
          fittedStyle={fittedStyle}
          onAspectRatioChange={isFocused ? setFocusedAspectRatio : undefined}
          onClick={handleToggle}
          onFullscreen={handleFullscreen}
          onContextMenu={(e) =>
            handleContextMenu(e, {
              id: 'screen-local',
              type: 'screen-local',
              label: `${session.displayName} · Экран (Вы)`,
            })
          }
        />
      )
    }

    if (id.endsWith('-screen')) {
      const peerId = id.slice(0, -7)
      const peer = remotePeers.find((p) => p.id === peerId)
      if (!peer || (!peer.screenProducerId && !peer.tracks['screen:video'])) return null
      const isWatching = watchedScreens.has(peerId)
      return (
        <RemoteScreenTile
          key={id}
          peer={peer}
          isThumbnail={isThumbnail}
          isFocused={isFocused}
          isWatching={isWatching}
          fittedStyle={fittedStyle}
          onAspectRatioChange={isFocused ? setFocusedAspectRatio : undefined}
          onWatch={() => watchScreen(peerId)}
          onStopWatch={() => unwatchScreen(peerId)}
          onFocus={handleToggle}
          onFullscreen={handleFullscreen}
          onContextMenu={(e) =>
            handleContextMenu(e, {
              id,
              peerId,
              type: 'remote-screen',
              label: `${peer.displayName} · Экран`,
            })
          }
        />
      )
    }

    const peer = remotePeers.find((p) => p.id === id)
    if (!peer) return null
    return (
      <RemotePeerTile
        key={id}
        peer={peer}
        isThumbnail={isThumbnail}
        isFocused={isFocused}
        userMuted={isMuted(id)}
        fittedStyle={fittedStyle}
        onAspectRatioChange={isFocused ? setFocusedAspectRatio : undefined}
        onFocus={handleToggle}
        onFullscreen={handleFullscreen}
        onContextMenu={(e) =>
          handleContextMenu(e, {
            id,
            type: 'remote-peer',
            label: peer.displayName,
          })
        }
      />
    )
  }

  if (phase === 'error') {
    return (
      <main className="room-viewport error-state">
        <div className="error-dialog-box">
          <div className="error-icon-circle">
            <AlertCircleIcon size={22} />
          </div>
          <h2>Ошибка подключения</h2>
          <p className="error-desc">{error}</p>
          <button className="primary" onClick={handleLeave}>
            Вернуться на главную
          </button>
        </div>
      </main>
    )
  }

  return (
    <div className="room-viewport">
      <header className="room-topbar">
        <div className="topbar-left">
          <CatLogo size={26} interactive={false} />
          <span className="room-title">Комната {session.roomId.slice(0, 8)}…</span>
          <button
            type="button"
            className={`btn-copy-link${copied ? ' is-copied' : ''}`}
            onClick={copyMeetingLink}
            title="Скопировать ссылку"
          >
            {copied ? <CheckIcon size={14} className="copied-icon" /> : <CopyIcon size={14} />}
            <span>{copied ? 'Скопировано' : 'Копировать ссылку'}</span>
          </button>
        </div>

        <div className="topbar-right">
          <div className="participants-badge" title="Количество участников">
            <UsersIcon size={15} />
            <span>{remotePeers.length + 1}</span>
          </div>

          {!joined && (
            <div
              className={`connection-pill ${
                phase === 'reconnecting' ? 'reconnecting' : 'connecting'
              }`}
            >
              <span className="status-dot-pulse" />
              <span className="status-text">
                {phase === 'reconnecting'
                  ? 'Переподключение…'
                  : 'Подключение…'}
              </span>
            </div>
          )}
        </div>
      </header>

      <div className="room-main-area">
        <div className="room-stage-column">
          <section className={`room-video-stage${activeFocusedId ? ' is-spotlight' : ''}`}>
            {activeFocusedId ? (
              <div className="spotlight-layout">
                <div className="spotlight-filmstrip">
                  {tileIds
                    .filter((id) => id !== activeFocusedId)
                    .map((id) => renderTile(id, { isThumbnail: true, isFocused: false }))}
                </div>
                <SpotlightStage aspectRatio={focusedAspectRatio}>
                  {(fittedStyle) =>
                    renderTile(activeFocusedId, {
                      isThumbnail: false,
                      isFocused: true,
                      fittedStyle,
                    })
                  }
                </SpotlightStage>
              </div>
            ) : (
              <div className="video-grid" data-count={totalTiles}>
                {tileIds.map((id) => renderTile(id, { isThumbnail: false, isFocused: false }))}
              </div>
            )}
          </section>

          {autoplayBlocked && (
            <button
              type="button"
              className="autoplay-unmute-banner"
              onClick={unlockAutoplayAudio}
            >
              <VolumeOffIcon size={16} />
              <span>Браузер заблокировал звук — нажмите, чтобы включить</span>
            </button>
          )}

          <footer className="room-bottom-dock">
            <div className="dock-container">
              <button
                type="button"
                className="dock-btn secondary"
                onClick={() => setSettingsOpen(true)}
                title="Настройки"
                aria-label="Настройки"
              >
                <SettingsIcon size={22} />
              </button>

              <span className="dock-divider" aria-hidden="true" />

              <button
                type="button"
                className={`dock-btn ${audioEnabled ? 'active' : 'danger-state'}`}
                onClick={handleToggleAudio}
                disabled={phase === 'connecting' || (phase === 'reconnecting' && !audioEnabled)}
                title={audioEnabled ? 'Выключить микрофон' : 'Включить микрофон'}
              >
                {audioEnabled ? <MicIcon size={22} /> : <MicOffIcon size={22} />}
              </button>

              <button
                type="button"
                className={`dock-btn ${videoEnabled ? 'active' : 'danger-state'}`}
                onClick={handleToggleVideo}
                disabled={phase === 'connecting' || (phase === 'reconnecting' && !videoEnabled)}
                title={videoEnabled ? 'Выключить камеру' : 'Включить камеру'}
              >
                {videoEnabled ? <VideoIcon size={22} /> : <VideoOffIcon size={22} />}
              </button>

              {supportsScreenShare && (
                <button
                  type="button"
                  className={`dock-btn ${screenEnabled ? 'screen-active' : 'secondary'}`}
                  onClick={toggleScreenShare}
                  disabled={phase === 'connecting' || (phase === 'reconnecting' && !screenEnabled)}
                  title={screenEnabled ? 'Остановить демонстрацию' : 'Демонстрация экрана'}
                >
                  {screenEnabled ? <ScreenShareOffIcon size={22} /> : <ScreenShareIcon size={22} />}
                </button>
              )}

              <span className="dock-divider" aria-hidden="true" />

              <button
                type="button"
                className="dock-btn leave-action"
                onClick={handleLeave}
                title="Покинуть встречу"
              >
                <LeaveIcon size={22} />
              </button>

              <button
                type="button"
                className={`dock-btn chat-toggle-btn ${chatOpen ? 'screen-active' : 'secondary'}`}
                onClick={handleToggleChat}
                title={chatOpen ? 'Закрыть чат' : 'Открыть чат'}
                aria-label={chatOpen ? 'Закрыть чат' : 'Открыть чат'}
                aria-expanded={chatOpen}
              >
                <ChatIcon size={22} />
                {chatUnreadCount > 0 && !chatOpen && (
                  <span className="dock-badge" aria-label={`Непрочитанных сообщений: ${chatUnreadCount}`}>
                    {chatUnreadCount > 99 ? '99+' : chatUnreadCount}
                  </span>
                )}
              </button>
            </div>
          </footer>
        </div>

        {chatOpen && (
          <ChatPanel
            messages={chatMessages}
            myPeerId={myPeerId}
            sending={chatSending}
            error={chatError}
            disabled={phase === 'connecting' || phase === 'error' || chatClosed}
            onSendMessage={sendChatMessage}
            onDeleteMessage={deleteChatMessage}
            onClose={handleCloseChat}
            backHandlerRef={chatBackRef}
          />
        )}
      </div>

      {phase === 'connecting' && (
        <div className="room-modal-backdrop">
          <div className="modal-content-card">
            <div className="stage-spinner" />
            <p>Входим в комнату…</p>
          </div>
        </div>
      )}

      {showReconnectOverlay && (
        <div className="room-modal-backdrop reconnecting">
          <div className="modal-content-card">
            <div className="stage-spinner amber" />
            <p>Связь с сервером потеряна. Переподключение…</p>
          </div>
        </div>
      )}

      {remotePeers.map((p) => (
        <AudioSink
          key={p.id}
          track={p.tracks['webcam:audio']}
          volume={getVolume(p.id)}
          muted={isMuted(p.id)}
        />
      ))}

      {contextMenu && (
        <TileContextMenu
          menu={contextMenu}
          onClose={() => setContextMenu(null)}
          volume={getVolume(contextMenu.id)}
          isMuted={isMuted(contextMenu.id)}
          onVolumeChange={(val) => setVolume(contextMenu.id, val)}
          onToggleMute={() => toggleMute(contextMenu.id)}
          isFocused={activeFocusedId === contextMenu.id}
          onToggleFocus={() => {
            setFocusedTileId((prev) => (prev === contextMenu.id ? null : contextMenu.id))
          }}
          onOpenFullscreen={() => openTileFullscreen(contextMenu.id)}
          isWatching={contextMenu.type === 'remote-screen' && watchedScreens.has(contextMenu.peerId)}
          onWatch={() => watchScreen(contextMenu.peerId)}
          onStopWatch={() => unwatchScreen(contextMenu.peerId)}
          audioEnabled={audioEnabled}
          videoEnabled={videoEnabled}
          toggleAudio={handleToggleAudio}
          toggleVideo={handleToggleVideo}
        />
      )}

      {fullscreenTileData && (
        <TileLightbox
          track={fullscreenTileData.track}
          label={fullscreenTileData.label}
          muted={fullscreenTileData.muted}
          fallbackInitial={fullscreenTileData.fallbackInitial}
          isScreen={fullscreenTileData.isScreen}
          onStopWatch={fullscreenTileData.onStopWatch}
          onClose={() => setFullscreenTileId(null)}
        />
      )}

      {settingsOpen && (
        <SettingsModal
          isOpen={settingsOpen}
          onClose={() => setSettingsOpen(false)}
          selectedMicId={selectedDevices.micId}
          selectedCameraId={selectedDevices.cameraId}
          onSelectMic={changeAudioDevice}
          onSelectCamera={changeVideoDevice}
          deepFilterEnabled={deepFilterEnabled}
          onToggleDeepFilter={toggleDeepFilter}
          attenuationDb={attenuationDb}
          onSelectAttenuation={setAttenuationDb}
          theme={theme}
          onSelectTheme={setTheme}
        />
      )}
    </div>
  )
}
