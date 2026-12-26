import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  CopyIcon,
  DownloadIcon,
  FileIcon,
  MaximizeIcon,
  MinimizeIcon,
  PaperclipIcon,
  PauseIcon,
  PlayIcon,
  SendIcon,
  TrashIcon,
  VolumeIcon,
  VolumeOffIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from './icons.jsx'
import { getSavedChatWidthRaw, setSavedChatWidth } from '../preferences.js'
import {
  LIGHTBOX_MAX_ZOOM,
  LIGHTBOX_MIN_ZOOM,
  useLightboxZoom,
} from '../hooks/useLightboxZoom.js'

const DEFAULT_MAX_FILES = 5
const DEFAULT_MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024
const MAX_TEXT_LENGTH = 4000
const GROUP_WINDOW_MS = 3 * 60 * 1000
const SCROLL_BOTTOM_THRESHOLD_PX = 120
const AUTO_SCROLL_THRESHOLD_PX = 64

const DEFAULT_CHAT_WIDTH = 360
const MIN_CHAT_WIDTH = 300
const MAX_CHAT_WIDTH = 640
const MAX_CHAT_VIEWPORT_RATIO = 0.55
const CHAT_WIDTH_STEP = 24

const RASTER_IMAGE_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
])

const PREVIEW_VIDEO_TYPES = new Set([
  'video/mp4',
  'video/webm',
])

const PREVIEW_AUDIO_TYPES = new Set([
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/mp4',
  'audio/webm',
])

const URL_RE = /https?:\/\/[^\s<>()]+/gi

function getViewportWidth() {
  if (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) && window.innerWidth > 0) {
    return window.innerWidth
  }
  return 1440
}

function getMaxChatWidth(viewportWidth = getViewportWidth()) {
  const byRatio = Math.floor(viewportWidth * MAX_CHAT_VIEWPORT_RATIO)
  return Math.max(MIN_CHAT_WIDTH, Math.min(MAX_CHAT_WIDTH, byRatio))
}

function clampChatWidth(width, viewportWidth = getViewportWidth()) {
  const numeric = Number(width)
  if (!Number.isFinite(numeric)) return DEFAULT_CHAT_WIDTH
  const maxWidth = getMaxChatWidth(viewportWidth)
  return Math.round(Math.max(MIN_CHAT_WIDTH, Math.min(maxWidth, numeric)))
}

function readSavedChatWidth() {
  const saved = getSavedChatWidthRaw()
  if (saved == null || saved === '') return clampChatWidth(DEFAULT_CHAT_WIDTH)
  return clampChatWidth(Number(saved))
}

function persistChatWidth(width) {
  setSavedChatWidth(width)
}

function normalizeMime(contentType) {
  return String(contentType || '').split(';')[0].trim().toLowerCase()
}

function getAttachmentPreviewKind(contentType) {
  const mime = normalizeMime(contentType)
  if (RASTER_IMAGE_TYPES.has(mime)) return 'image'
  if (PREVIEW_VIDEO_TYPES.has(mime)) return 'video'
  if (PREVIEW_AUDIO_TYPES.has(mime)) return 'audio'
  return 'file'
}

function getFileExtension(filename) {
  const name = String(filename || '').trim()
  const dotIdx = name.lastIndexOf('.')
  if (dotIdx <= 0 || dotIdx === name.length - 1) return ''
  const ext = name.slice(dotIdx + 1).toUpperCase()
  return ext.length <= 5 ? ext : ext.slice(0, 4)
}

function formatMediaTime(seconds) {
  const value = Number(seconds)
  if (!Number.isFinite(value) || value < 0) return '0:00'
  const total = Math.floor(value)
  const mins = Math.floor(total / 60)
  const secs = String(total % 60).padStart(2, '0')
  return `${mins}:${secs}`
}

function safeCreateObjectUrl(file) {
  if (typeof URL?.createObjectURL !== 'function' || !file) return null
  try {
    return URL.createObjectURL(file)
  } catch {
    return null
  }
}

function safeRevokeObjectUrl(url) {
  if (url && typeof URL?.revokeObjectURL === 'function') {
    try {
      URL.revokeObjectURL(url)
    } catch {
      // ignore invalid object URL errors
    }
  }
}

function renderMessageText(text) {
  if (!text) return null
  const nodes = []
  let lastIndex = 0
  URL_RE.lastIndex = 0

  let match = URL_RE.exec(text)
  while (match !== null) {
    const start = match.index
    let rawUrl = match[0]
    let trailing = ''

    while (rawUrl.length > 0 && /[.,!?;:'"]$/.test(rawUrl)) {
      trailing = rawUrl.slice(-1) + trailing
      rawUrl = rawUrl.slice(0, -1)
    }

    if (start > lastIndex) {
      nodes.push(text.slice(lastIndex, start))
    }

    let validHref = null
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        validHref = parsed.href
      }
    } catch {
      validHref = null
    }

    if (validHref) {
      nodes.push(
        <a
          key={`link-${start}`}
          className="chat-message-link"
          href={validHref}
          target="_blank"
          rel="noopener noreferrer"
        >
          {rawUrl}
        </a>,
      )
    } else {
      nodes.push(rawUrl)
    }

    if (trailing) {
      nodes.push(trailing)
    }

    lastIndex = start + match[0].length
    match = URL_RE.exec(text)
  }

  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex))
  }

  return nodes
}

export function formatFileSize(bytes) {
  const size = Number(bytes) || 0
  if (size < 1024) return `${size} Б`
  if (size < 1024 * 1024) {
    const kb = size / 1024
    return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1).replace('.', ',')} КБ`
  }
  const mb = size / (1024 * 1024)
  return `${mb >= 10 ? Math.round(mb) : mb.toFixed(1).replace('.', ',')} МБ`
}

function formatMessageTime(iso) {
  if (!iso) return ''
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const hours = String(date.getHours()).padStart(2, '0')
  const minutes = String(date.getMinutes()).padStart(2, '0')
  return `${hours}:${minutes}`
}

function isGroupedMessage(prevMsg, currMsg) {
  if (!prevMsg || !currMsg) return false
  if (!prevMsg.peer_id || prevMsg.peer_id !== currMsg.peer_id) return false
  const prevTime = Date.parse(prevMsg.created_at)
  const currTime = Date.parse(currMsg.created_at)
  if (Number.isNaN(prevTime) || Number.isNaN(currTime)) return false
  return currTime - prevTime >= 0 && currTime - prevTime <= GROUP_WINDOW_MS
}

function ChatVideoPlayer({
  attachment,
  isLightbox = false,
  autoPlay = false,
  initialTime = 0,
  initialVolume = 1,
  initialMuted = false,
  zoomTransform = null,
  onConsumeDragged,
  onOpenFullscreen,
  onCloseFullscreen,
  onContextMenu,
}) {
  const videoRef = useRef(null)
  const seekAppliedRef = useRef(false)
  const lastVolumeRef = useRef(initialVolume > 0 ? initialVolume : 1)
  const [playing, setPlaying] = useState(Boolean(autoPlay))
  const [muted, setMuted] = useState(Boolean(initialMuted))
  const [volume, setVolume] = useState(
    Number.isFinite(Number(initialVolume)) ? Math.max(0, Math.min(1, Number(initialVolume))) : 1,
  )
  const [currentTime, setCurrentTime] = useState(Number(initialTime) || 0)
  const [duration, setDuration] = useState(0)

  useEffect(() => {
    const el = videoRef.current
    if (!el) return
    el.volume = volume
    el.muted = muted
  }, [volume, muted])

  useEffect(() => {
    if (!autoPlay) return
    const el = videoRef.current
    if (!el) return
    const p = el.play?.()
    if (p && typeof p.catch === 'function') p.catch(() => {})
  }, [autoPlay])

  const togglePlay = useCallback(() => {
    const el = videoRef.current
    if (!el) return
    if (el.paused) {
      const p = el.play?.()
      if (p && typeof p.catch === 'function') p.catch(() => {})
    } else {
      el.pause?.()
    }
  }, [])

  const toggleMute = useCallback(() => {
    const el = videoRef.current
    const isEffectivelyMuted = muted || volume === 0
    if (isEffectivelyMuted) {
      const nextVolume = lastVolumeRef.current > 0 ? lastVolumeRef.current : 1
      if (el) {
        el.muted = false
        el.volume = nextVolume
      }
      setMuted(false)
      setVolume(nextVolume)
    } else {
      lastVolumeRef.current = volume
      if (el) el.muted = true
      setMuted(true)
    }
  }, [muted, volume])

  const handleVolumeChange = useCallback((e) => {
    const raw = Number(e.target?.value)
    const nextVolume = Number.isFinite(raw) ? Math.max(0, Math.min(1, raw)) : 0
    const nextMuted = nextVolume === 0
    if (nextVolume > 0) {
      lastVolumeRef.current = nextVolume
    }
    const el = videoRef.current
    if (el) {
      el.volume = nextVolume
      el.muted = nextMuted
    }
    setVolume(nextVolume)
    setMuted(nextMuted)
  }, [])

  const handleSeek = useCallback((e) => {
    const el = videoRef.current
    const nextTime = Number(e.target?.value) || 0
    if (el) el.currentTime = nextTime
    setCurrentTime(nextTime)
  }, [])

  const handleScreenAction = useCallback((e) => {
    e?.stopPropagation?.()
    if (isLightbox) {
      onCloseFullscreen?.()
      return
    }
    const el = videoRef.current
    const savedTime = Number(el?.currentTime ?? currentTime) || 0
    const savedVolume = Number(el?.volume ?? volume)
    const savedMuted = Boolean(el?.muted ?? muted)
    el?.pause?.()
    setPlaying(false)
    onOpenFullscreen?.({
      time: savedTime,
      volume: Number.isFinite(savedVolume) ? savedVolume : 1,
      muted: savedMuted,
    })
  }, [isLightbox, onCloseFullscreen, currentTime, volume, muted, onOpenFullscreen])

  const effectiveVolume = muted ? 0 : volume
  const progressPercent = duration > 0 ? Math.min(100, (currentTime / duration) * 100) : 0
  const volumePercent = Math.min(100, Math.max(0, effectiveVolume * 100))
  const zoom = zoomTransform?.zoom ?? 1
  const pan = zoomTransform?.pan ?? { x: 0, y: 0 }

  const videoEl = (
    <video
      ref={videoRef}
      className="chat-attachment-video"
      src={attachment.download_url}
      preload="metadata"
      autoPlay={autoPlay}
      playsInline
      onClick={(e) => {
        e?.stopPropagation?.()
        if (isLightbox && onConsumeDragged?.()) return
        togglePlay()
      }}
      onDoubleClick={isLightbox ? undefined : handleScreenAction}
      onLoadedMetadata={(e) => {
        const target = e.currentTarget || videoRef.current
        if (target) {
          target.volume = volume
          target.muted = muted
          if (!seekAppliedRef.current && initialTime > 0) {
            seekAppliedRef.current = true
            target.currentTime = initialTime
          }
          const d = Number(target.duration) || 0
          setDuration(d)
        }
      }}
      onTimeUpdate={(e) => {
        const t = Number(e.currentTarget?.currentTime ?? videoRef.current?.currentTime) || 0
        setCurrentTime(t)
      }}
      onPlay={() => setPlaying(true)}
      onPause={() => setPlaying(false)}
      onEnded={() => setPlaying(false)}
    />
  )

  const playOverlayEl = !playing ? (
    <button
      type="button"
      className="chat-video-play-overlay"
      onClick={(e) => {
        e?.stopPropagation?.()
        togglePlay()
      }}
      onPointerDown={isLightbox ? (e) => e.stopPropagation() : undefined}
      onDoubleClick={isLightbox ? (e) => e.stopPropagation() : undefined}
      title="Воспроизвести"
      aria-label="Воспроизвести"
    >
      <PlayIcon size={isLightbox ? 24 : 20} />
    </button>
  ) : null

  return (
    <div
      className={`chat-attachment-media is-video chat-video-player${isLightbox ? ' is-lightbox' : ''}`}
      onContextMenu={onContextMenu}
    >
      {isLightbox ? (
        <div className="chat-video-lightbox-frame">
          <div
            className="chat-lightbox-viewport"
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${zoom})` }}
          >
            {videoEl}
          </div>
          {playOverlayEl}
        </div>
      ) : (
        <>
          {videoEl}
          {playOverlayEl}
        </>
      )}

      <div
        className="chat-video-controls"
        onClick={(e) => e.stopPropagation()}
        onPointerDown={isLightbox ? (e) => e.stopPropagation() : undefined}
        onDoubleClick={isLightbox ? (e) => e.stopPropagation() : undefined}
      >
        <button
          type="button"
          className="chat-video-ctrl-btn"
          onClick={togglePlay}
          title={playing ? 'Пауза' : 'Воспроизвести'}
          aria-label={playing ? 'Пауза' : 'Воспроизвести'}
        >
          {playing ? <PauseIcon size={14} /> : <PlayIcon size={14} />}
        </button>

        <input
          type="range"
          className="chat-video-slider chat-video-seek"
          min="0"
          max={duration > 0 ? duration : 0}
          step="0.1"
          value={duration > 0 ? Math.min(currentTime, duration) : 0}
          onChange={handleSeek}
          disabled={duration <= 0}
          aria-label="Перемотка видео"
          style={{
            background: `linear-gradient(to right, var(--accent) 0%, var(--accent) ${progressPercent}%, var(--video-slider-track, var(--border-hover)) ${progressPercent}%, var(--video-slider-track, var(--border-hover)) 100%)`,
          }}
        />

        <span className="chat-video-time">{formatMediaTime(currentTime)}</span>

        <div className="chat-video-volume">
          <button
            type="button"
            className="chat-video-ctrl-btn"
            onClick={toggleMute}
            title={effectiveVolume === 0 ? 'Включить звук' : 'Выключить звук'}
            aria-label={effectiveVolume === 0 ? 'Включить звук' : 'Выключить звук'}
          >
            {effectiveVolume === 0 ? <VolumeOffIcon size={14} /> : <VolumeIcon size={14} />}
          </button>
          <div className="chat-video-volume-wrap">
            <input
              type="range"
              className="chat-video-slider chat-video-volume-slider"
              min="0"
              max="1"
              step="0.05"
              value={effectiveVolume}
              onChange={handleVolumeChange}
              aria-label="Громкость видео"
              style={{
                background: `linear-gradient(to right, var(--accent) 0%, var(--accent) ${volumePercent}%, var(--video-slider-track, var(--border-hover)) ${volumePercent}%, var(--video-slider-track, var(--border-hover)) 100%)`,
              }}
            />
          </div>
        </div>

        <button
          type="button"
          className="chat-video-ctrl-btn chat-video-fullscreen-btn"
          onClick={handleScreenAction}
          title={isLightbox ? 'Свернуть видео' : 'Открыть видео на весь экран'}
          aria-label={isLightbox ? 'Свернуть видео' : 'Открыть видео на весь экран'}
        >
          {isLightbox ? <MinimizeIcon size={15} /> : <MaximizeIcon size={14} />}
        </button>
      </div>
    </div>
  )
}

export default function ChatPanel({
  messages = [],
  myPeerId = '',
  sending = false,
  error = null,
  disabled = false,
  onSendMessage,
  onDeleteMessage,
  onClose,
  backHandlerRef = null,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
}) {
  const [draft, setDraft] = useState('')
  const [stagedFiles, setStagedFiles] = useState([])
  const [validationError, setValidationError] = useState(null)
  const [isDragging, setIsDragging] = useState(false)
  const [lightboxId, setLightboxId] = useState(null)
  const [lightboxMediaState, setLightboxMediaState] = useState({
    time: 0,
    volume: 1,
    muted: false,
  })
  const [showScrollBottom, setShowScrollBottom] = useState(false)
  const [contextMenu, setContextMenu] = useState(null)
  const [chatWidth, setChatWidth] = useState(() => readSavedChatWidth())
  const [isResizing, setIsResizing] = useState(false)

  const listRef = useRef(null)
  const fileInputRef = useRef(null)
  const textareaRef = useRef(null)
  const contextMenuRef = useRef(null)
  const lightboxRootRef = useRef(null)
  const lightboxStageRef = useRef(null)
  const fileSeqRef = useRef(0)
  const shouldAutoScrollRef = useRef(true)
  const stagedFilesRef = useRef([])
  stagedFilesRef.current = stagedFiles
  const chatWidthRef = useRef(chatWidth)
  chatWidthRef.current = chatWidth
  const resizeStateRef = useRef(null)

  const lightboxItems = useMemo(() => {
    const items = []
    for (const msg of messages) {
      const attachments = Array.isArray(msg.attachments) ? msg.attachments : []
      for (const att of attachments) {
        const kind = getAttachmentPreviewKind(att.content_type)
        if ((kind === 'image' || kind === 'video') && att.download_url) {
          items.push({
            id: att.id,
            kind,
            filename: att.filename || 'Файл',
            sizeBytes: att.size_bytes,
            url: att.download_url,
          })
        }
      }
    }
    return items
  }, [messages])

  const activeLightboxIndex = useMemo(() => {
    if (!lightboxId) return -1
    return lightboxItems.findIndex((item) => item.id === lightboxId)
  }, [lightboxId, lightboxItems])

  const activeLightboxItem = activeLightboxIndex >= 0 ? lightboxItems[activeLightboxIndex] : null

  const {
    zoom: lightboxZoom,
    pan: lightboxPan,
    dragging: lightboxDragging,
    zoomIn: lightboxZoomIn,
    zoomOut: lightboxZoomOut,
    resetZoom: lightboxResetZoom,
    handleDoubleClick: handleLightboxDoubleClick,
    handlePointerDown: handleLightboxPointerDown,
    handlePointerMove: handleLightboxPointerMove,
    handlePointerUp: handleLightboxPointerUp,
    consumeDragged: consumeLightboxDragged,
  } = useLightboxZoom({
    enabled: Boolean(activeLightboxItem),
    resetKey: activeLightboxItem?.id || null,
    rootRef: lightboxRootRef,
    stageRef: lightboxStageRef,
  })

  const openLightbox = useCallback((id, mediaState = null) => {
    setLightboxMediaState({
      time: Number(mediaState?.time) || 0,
      volume:
        mediaState && Number.isFinite(Number(mediaState.volume))
          ? Math.max(0, Math.min(1, Number(mediaState.volume)))
          : 1,
      muted: Boolean(mediaState?.muted),
    })
    setLightboxId(id)
    setContextMenu(null)
  }, [])

  const closeLightbox = useCallback(() => {
    setLightboxMediaState({ time: 0, volume: 1, muted: false })
    setLightboxId(null)
  }, [])

  const showPrevLightbox = useCallback(() => {
    if (lightboxItems.length < 2) return
    setLightboxMediaState({ time: 0, volume: 1, muted: false })
    setLightboxId((curr) => {
      const idx = lightboxItems.findIndex((item) => item.id === curr)
      if (idx < 0) return curr
      const prevIdx = (idx - 1 + lightboxItems.length) % lightboxItems.length
      return lightboxItems[prevIdx].id
    })
  }, [lightboxItems])

  const showNextLightbox = useCallback(() => {
    if (lightboxItems.length < 2) return
    setLightboxMediaState({ time: 0, volume: 1, muted: false })
    setLightboxId((curr) => {
      const idx = lightboxItems.findIndex((item) => item.id === curr)
      if (idx < 0) return curr
      const nextIdx = (idx + 1) % lightboxItems.length
      return lightboxItems[nextIdx].id
    })
  }, [lightboxItems])

  const closeContextMenu = useCallback(() => {
    setContextMenu(null)
  }, [])

  useEffect(() => {
    if (!backHandlerRef) return undefined
    backHandlerRef.current = () => {
      if (contextMenu) {
        closeContextMenu()
        return true
      }
      if (activeLightboxItem) {
        closeLightbox()
        return true
      }
      return false
    }
    return () => {
      backHandlerRef.current = null
    }
  }, [backHandlerRef, contextMenu, activeLightboxItem, closeContextMenu, closeLightbox])

  const openContextMenu = useCallback((e, { message, attachment = null, isOwn }) => {
    e?.preventDefault?.()
    e?.stopPropagation?.()
    const attachments = Array.isArray(message?.attachments) ? message.attachments : []
    const downloadAttachment = attachment || (attachments.length === 1 ? attachments[0] : null)
    const canDownload = Boolean(downloadAttachment?.download_url)
    const canCopy = Boolean(message?.text)
    const canDelete = Boolean(isOwn && !disabled && onDeleteMessage && message?.id)
    if (!canDownload && !canCopy && !canDelete) return

    const menuWidth = 216
    const menuItemCount = (canDownload ? 1 : 0) + (canCopy ? 1 : 0) + (canDelete ? 1 : 0)
    const menuHeight = 16 + menuItemCount * 38 + (canDelete && (canDownload || canCopy) ? 10 : 0)
    const vw = getViewportWidth()
    const vh = typeof window !== 'undefined' && Number.isFinite(window.innerHeight)
      ? window.innerHeight
      : 900
    const rawX = Number(e?.clientX) || 12
    const rawY = Number(e?.clientY) || 12
    const x = Math.max(10, Math.min(vw - menuWidth - 10, rawX))
    const y = Math.max(10, Math.min(vh - menuHeight - 10, rawY))

    setContextMenu({
      x,
      y,
      message,
      downloadAttachment: canDownload ? downloadAttachment : null,
      canCopy,
      canDelete,
    })
  }, [disabled, onDeleteMessage])

  useEffect(() => {
    if (lightboxId && activeLightboxIndex === -1) {
      closeLightbox()
    }
  }, [lightboxId, activeLightboxIndex, closeLightbox])

  useEffect(() => {
    if (!contextMenu) return undefined
    if (typeof window?.addEventListener !== 'function') return undefined

    function handlePointerDown(e) {
      if (contextMenuRef.current && !contextMenuRef.current.contains?.(e.target)) {
        closeContextMenu()
      }
    }
    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault?.()
        closeContextMenu()
      }
    }
    function handleDismiss() {
      closeContextMenu()
    }

    window.addEventListener('pointerdown', handlePointerDown)
    window.addEventListener('keydown', handleKeyDown)
    window.addEventListener('resize', handleDismiss)
    window.addEventListener('scroll', handleDismiss, true)
    return () => {
      window.removeEventListener('pointerdown', handlePointerDown)
      window.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('resize', handleDismiss)
      window.removeEventListener('scroll', handleDismiss, true)
    }
  }, [contextMenu, closeContextMenu])

  useEffect(() => {
    if (!activeLightboxItem) return undefined
    if (typeof window?.addEventListener !== 'function') return undefined

    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault?.()
        closeLightbox()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault?.()
        showPrevLightbox()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault?.()
        showNextLightbox()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activeLightboxItem, closeLightbox, showPrevLightbox, showNextLightbox])

  useEffect(() => {
    if (typeof window?.addEventListener !== 'function') return undefined
    function handleWindowResize() {
      setChatWidth((prev) => clampChatWidth(prev, getViewportWidth()))
    }
    window.addEventListener('resize', handleWindowResize)
    return () => window.removeEventListener('resize', handleWindowResize)
  }, [])

  useEffect(() => {
    if (!isResizing) return undefined
    if (typeof window?.addEventListener !== 'function') return undefined

    const prevCursor = typeof document !== 'undefined' ? document.body?.style?.cursor : ''
    const prevUserSelect = typeof document !== 'undefined' ? document.body?.style?.userSelect : ''
    if (typeof document !== 'undefined' && document.body?.style) {
      document.body.style.cursor = 'col-resize'
      document.body.style.userSelect = 'none'
    }

    function handlePointerMove(e) {
      const state = resizeStateRef.current
      if (!state) return
      const delta = state.startX - (Number(e.clientX) || 0)
      const nextWidth = clampChatWidth(state.startWidth + delta)
      chatWidthRef.current = nextWidth
      setChatWidth(nextWidth)
    }

    function handlePointerUp() {
      resizeStateRef.current = null
      setIsResizing(false)
      persistChatWidth(chatWidthRef.current)
    }

    window.addEventListener('pointermove', handlePointerMove)
    window.addEventListener('pointerup', handlePointerUp)
    window.addEventListener('pointercancel', handlePointerUp)
    return () => {
      window.removeEventListener('pointermove', handlePointerMove)
      window.removeEventListener('pointerup', handlePointerUp)
      window.removeEventListener('pointercancel', handlePointerUp)
      if (typeof document !== 'undefined' && document.body?.style) {
        document.body.style.cursor = prevCursor || ''
        document.body.style.userSelect = prevUserSelect || ''
      }
    }
  }, [isResizing])

  useEffect(() => {
    return () => {
      for (const item of stagedFilesRef.current) {
        safeRevokeObjectUrl(item.previewUrl)
      }
    }
  }, [])

  function handleResizePointerDown(e) {
    if (e.button != null && e.button !== 0) return
    e.preventDefault?.()
    resizeStateRef.current = {
      startX: Number(e.clientX) || 0,
      startWidth: chatWidthRef.current,
    }
    setIsResizing(true)
  }

  function handleResizeDoubleClick() {
    const nextWidth = clampChatWidth(DEFAULT_CHAT_WIDTH)
    chatWidthRef.current = nextWidth
    setChatWidth(nextWidth)
    persistChatWidth(nextWidth)
  }

  function handleResizeKeyDown(e) {
    if (e.key === 'ArrowLeft') {
      e.preventDefault?.()
      const nextWidth = clampChatWidth(chatWidthRef.current + CHAT_WIDTH_STEP)
      chatWidthRef.current = nextWidth
      setChatWidth(nextWidth)
      persistChatWidth(nextWidth)
    } else if (e.key === 'ArrowRight') {
      e.preventDefault?.()
      const nextWidth = clampChatWidth(chatWidthRef.current - CHAT_WIDTH_STEP)
      chatWidthRef.current = nextWidth
      setChatWidth(nextWidth)
      persistChatWidth(nextWidth)
    } else if (e.key === 'Home') {
      e.preventDefault?.()
      const nextWidth = clampChatWidth(MAX_CHAT_WIDTH)
      chatWidthRef.current = nextWidth
      setChatWidth(nextWidth)
      persistChatWidth(nextWidth)
    } else if (e.key === 'End') {
      e.preventDefault?.()
      const nextWidth = clampChatWidth(MIN_CHAT_WIDTH)
      chatWidthRef.current = nextWidth
      setChatWidth(nextWidth)
      persistChatWidth(nextWidth)
    }
  }

  const scrollToBottom = useCallback((behavior = 'auto') => {
    const el = listRef.current
    if (!el) return
    if (typeof el.scrollTo === 'function') {
      el.scrollTo({ top: el.scrollHeight, behavior })
    } else {
      el.scrollTop = el.scrollHeight
    }
    shouldAutoScrollRef.current = true
    setShowScrollBottom(false)
  }, [])

  useEffect(() => {
    if (!shouldAutoScrollRef.current) return
    scrollToBottom('auto')
  }, [messages, scrollToBottom])

  useEffect(() => {
    const el = textareaRef.current
    if (!el || !el.style) return
    el.style.height = 'auto'
    const nextHeight = Math.min(el.scrollHeight || 0, 120)
    if (nextHeight > 0) {
      el.style.height = `${nextHeight}px`
    }
  }, [draft])

  function handleListScroll() {
    const el = listRef.current
    if (!el) return
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight
    shouldAutoScrollRef.current = distanceFromBottom <= AUTO_SCROLL_THRESHOLD_PX
    setShowScrollBottom(distanceFromBottom > SCROLL_BOTTOM_THRESHOLD_PX)
  }

  function addFiles(incomingFiles) {
    if (disabled || sending) return
    const maxMb = Math.round(maxFileSizeBytes / (1024 * 1024))
    let nextError = null
    const accepted = []
    let remainingSlots = maxFiles - stagedFiles.length

    for (const file of incomingFiles) {
      if (!file) continue
      if (file.size === 0) {
        nextError = `Файл «${file.name || 'без имени'}» пустой`
        continue
      }
      if (file.size > maxFileSizeBytes) {
        nextError = `Файл «${file.name || 'без имени'}» превышает лимит ${maxMb} МБ`
        continue
      }
      if (remainingSlots <= 0) {
        nextError = `Можно прикрепить не более ${maxFiles} файлов к одному сообщению`
        continue
      }
      remainingSlots -= 1
      fileSeqRef.current += 1
      const previewUrl = RASTER_IMAGE_TYPES.has(normalizeMime(file.type))
        ? safeCreateObjectUrl(file)
        : null
      accepted.push({ id: `staged-${fileSeqRef.current}`, file, previewUrl })
    }

    if (accepted.length > 0) {
      setStagedFiles((prev) => [...prev, ...accepted])
    }
    setValidationError(nextError)
  }

  function handleFileInputChange(e) {
    const files = Array.from(e.target?.files || [])
    if (files.length > 0) {
      addFiles(files)
    }
    if (e.target) {
      e.target.value = ''
    }
  }

  function handlePaste(e) {
    if (disabled || sending) return
    const clipboardData = e.clipboardData
    if (!clipboardData) return

    let pastedFiles = []
    if (clipboardData.files && clipboardData.files.length > 0) {
      pastedFiles = Array.from(clipboardData.files)
    } else if (clipboardData.items && clipboardData.items.length > 0) {
      for (const item of Array.from(clipboardData.items)) {
        if (item?.kind === 'file' && typeof item.getAsFile === 'function') {
          const file = item.getAsFile()
          if (file) pastedFiles.push(file)
        }
      }
    }

    if (pastedFiles.length > 0) {
      e.preventDefault?.()
      addFiles(pastedFiles)
    }
  }

  function removeStagedFile(id) {
    if (sending) return
    setStagedFiles((prev) => {
      const target = prev.find((item) => item.id === id)
      if (target) safeRevokeObjectUrl(target.previewUrl)
      return prev.filter((item) => item.id !== id)
    })
    setValidationError(null)
  }

  function handleDragOver(e) {
    e.preventDefault()
    if (!disabled && !sending) {
      setIsDragging(true)
    }
  }

  function handleDragLeave(e) {
    if (e.currentTarget && !e.currentTarget.contains?.(e.relatedTarget)) {
      setIsDragging(false)
    }
  }

  function handleDrop(e) {
    e.preventDefault()
    setIsDragging(false)
    if (disabled || sending) return
    const files = Array.from(e.dataTransfer?.files || [])
    if (files.length > 0) {
      addFiles(files)
    }
  }

  async function submitMessage() {
    if (disabled || sending) return
    const trimmed = draft.trim()
    if (!trimmed && stagedFiles.length === 0) return
    if (trimmed.length > MAX_TEXT_LENGTH) {
      setValidationError(`Сообщение не должно превышать ${MAX_TEXT_LENGTH} символов`)
      return
    }

    setValidationError(null)
    shouldAutoScrollRef.current = true
    try {
      const result = await onSendMessage?.({
        text: trimmed,
        files: stagedFiles.map((item) => item.file),
      })
      if (result !== false) {
        for (const item of stagedFiles) {
          safeRevokeObjectUrl(item.previewUrl)
        }
        setDraft('')
        setStagedFiles([])
        if (textareaRef.current?.style) {
          textareaRef.current.style.height = 'auto'
        }
      }
    } catch {
      // Ошибка отображается через prop error; черновик и файлы сохраняются
    }
  }

  function handleFormSubmit(e) {
    e.preventDefault()
    submitMessage()
  }

  function handleTextareaKeyDown(e) {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      submitMessage()
    }
  }

  async function handleCopyContextText() {
    const text = contextMenu?.message?.text
    closeContextMenu()
    if (!text) return
    try {
      await navigator?.clipboard?.writeText?.(text)
    } catch {
      // буфер обмена может быть недоступен без HTTPS/разрешения
    }
  }

  async function handleDeleteContextMessage() {
    const messageId = contextMenu?.message?.id
    closeContextMenu()
    if (!messageId || !onDeleteMessage) return
    try {
      await onDeleteMessage(messageId)
    } catch {
      // Ошибка отображается через prop error
    }
  }

  const displayedError = validationError || error
  const canSubmit = !disabled && !sending && (Boolean(draft.trim()) || stagedFiles.length > 0)
  const hasMultipleMedia = lightboxItems.length > 1
  const maxChatWidth = getMaxChatWidth()

  const contextMenuNode = contextMenu ? (
    <div
      ref={contextMenuRef}
      className="chat-context-menu"
      role="menu"
      style={{ left: `${contextMenu.x}px`, top: `${contextMenu.y}px` }}
      onClick={(e) => e.stopPropagation()}
    >
      <div className="menu-actions">
        {contextMenu.downloadAttachment && (
          <a
            className="menu-item-btn"
            role="menuitem"
            href={contextMenu.downloadAttachment.download_url}
            download={contextMenu.downloadAttachment.filename}
            onClick={closeContextMenu}
          >
            <DownloadIcon size={16} />
            <span>Скачать</span>
          </a>
        )}
        {contextMenu.canCopy && (
          <button
            type="button"
            className="menu-item-btn"
            role="menuitem"
            onClick={handleCopyContextText}
          >
            <CopyIcon size={16} />
            <span>Копировать текст</span>
          </button>
        )}
      </div>

      {contextMenu.canDelete && (
        <>
          {(contextMenu.downloadAttachment || contextMenu.canCopy) && (
            <div className="menu-divider" />
          )}
          <div className="menu-actions">
            <button
              type="button"
              className="menu-item-btn danger-text"
              role="menuitem"
              onClick={handleDeleteContextMessage}
            >
              <TrashIcon size={16} />
              <span>Удалить сообщение</span>
            </button>
          </div>
        </>
      )}
    </div>
  ) : null

  const lightboxNode = activeLightboxItem ? (
    <div
      ref={lightboxRootRef}
      className="chat-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label="Просмотр вложения"
    >
      <header className="chat-lightbox-header">
        <div className="chat-lightbox-meta">
          <span className="chat-lightbox-filename" title={activeLightboxItem.filename}>
            {activeLightboxItem.filename}
          </span>
          <span className="chat-lightbox-details">
            {activeLightboxItem.sizeBytes != null && formatFileSize(activeLightboxItem.sizeBytes)}
            {hasMultipleMedia && ` · ${activeLightboxIndex + 1} / ${lightboxItems.length}`}
          </span>
        </div>

        <div className="chat-lightbox-actions">
          <div className="tile-lightbox-zoom">
            <button
              type="button"
              className="chat-lightbox-btn"
              onClick={lightboxZoomOut}
              disabled={lightboxZoom <= LIGHTBOX_MIN_ZOOM}
              title="Уменьшить"
              aria-label="Уменьшить"
            >
              <ZoomOutIcon size={16} />
            </button>
            <button
              type="button"
              className="tile-lightbox-zoom-label"
              onClick={lightboxResetZoom}
              disabled={lightboxZoom === 1}
              title="Сбросить масштаб"
              aria-label={`Масштаб ${Math.round(lightboxZoom * 100)}%, сбросить`}
            >
              {Math.round(lightboxZoom * 100)}%
            </button>
            <button
              type="button"
              className="chat-lightbox-btn"
              onClick={lightboxZoomIn}
              disabled={lightboxZoom >= LIGHTBOX_MAX_ZOOM}
              title="Увеличить"
              aria-label="Увеличить"
            >
              <ZoomInIcon size={16} />
            </button>
          </div>
          <a
            className="chat-lightbox-btn"
            href={activeLightboxItem.url}
            download={activeLightboxItem.filename}
            title={`Скачать ${activeLightboxItem.filename}`}
            aria-label={`Скачать ${activeLightboxItem.filename}`}
          >
            <DownloadIcon size={18} />
          </a>
          <button
            type="button"
            className="chat-lightbox-btn"
            onClick={closeLightbox}
            title="Закрыть просмотр"
            aria-label="Закрыть просмотр"
          >
            <CloseIcon size={18} />
          </button>
        </div>
      </header>

      <div
        ref={lightboxStageRef}
        className={`chat-lightbox-stage${lightboxZoom > 1 ? ' is-zoomed' : ''}${lightboxDragging ? ' is-dragging' : ''}`}
        onClick={() => {
          if (consumeLightboxDragged()) return
          if (lightboxZoom <= 1) closeLightbox()
        }}
        onDoubleClick={handleLightboxDoubleClick}
        onPointerDown={handleLightboxPointerDown}
        onPointerMove={handleLightboxPointerMove}
        onPointerUp={handleLightboxPointerUp}
        onPointerCancel={handleLightboxPointerUp}
      >
        {hasMultipleMedia && (
          <button
            type="button"
            className="chat-lightbox-nav is-prev"
            onClick={(e) => {
              e.stopPropagation()
              showPrevLightbox()
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            title="Предыдущий файл"
            aria-label="Предыдущий файл"
          >
            <ChevronLeftIcon size={24} />
          </button>
        )}

        {activeLightboxItem.kind === 'video' ? (
          <ChatVideoPlayer
            key={activeLightboxItem.id}
            attachment={{
              id: activeLightboxItem.id,
              filename: activeLightboxItem.filename,
              download_url: activeLightboxItem.url,
            }}
            isLightbox
            autoPlay
            initialTime={lightboxMediaState.time}
            initialVolume={lightboxMediaState.volume}
            initialMuted={lightboxMediaState.muted}
            zoomTransform={{ zoom: lightboxZoom, pan: lightboxPan }}
            onConsumeDragged={consumeLightboxDragged}
            onCloseFullscreen={closeLightbox}
          />
        ) : (
          <div
            className="chat-lightbox-viewport"
            style={{ transform: `translate3d(${lightboxPan.x}px, ${lightboxPan.y}px, 0) scale(${lightboxZoom})` }}
          >
            <img
              className="chat-lightbox-media"
              src={activeLightboxItem.url}
              alt={activeLightboxItem.filename}
              draggable={false}
              onDragStart={(e) => e.preventDefault()}
              onClick={(e) => e.stopPropagation()}
            />
          </div>
        )}

        {hasMultipleMedia && (
          <button
            type="button"
            className="chat-lightbox-nav is-next"
            onClick={(e) => {
              e.stopPropagation()
              showNextLightbox()
            }}
            onPointerDown={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            title="Следующий файл"
            aria-label="Следующий файл"
          >
            <ChevronRightIcon size={24} />
          </button>
        )}
      </div>
    </div>
  ) : null

  return (
    <>
      <aside
        className={`chat-drawer${isDragging ? ' is-dragging' : ''}${isResizing ? ' is-resizing' : ''}`}
        style={{ '--chat-width': `${chatWidth}px` }}
        aria-label="Чат комнаты"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <div
          className="chat-resize-handle"
          role="separator"
          aria-orientation="vertical"
          aria-label="Изменить ширину чата"
          aria-valuemin={MIN_CHAT_WIDTH}
          aria-valuemax={maxChatWidth}
          aria-valuenow={chatWidth}
          tabIndex={0}
          title="Потяните, чтобы изменить ширину (двойной клик — сброс)"
          onPointerDown={handleResizePointerDown}
          onDoubleClick={handleResizeDoubleClick}
          onKeyDown={handleResizeKeyDown}
        />

        <header className="chat-drawer-header">
          <div className="chat-drawer-title">
            <h2>Чат</h2>
            {messages.length > 0 && (
              <span className="chat-header-count" aria-label={`Всего сообщений: ${messages.length}`}>
                {messages.length}
              </span>
            )}
          </div>
          {onClose && (
            <button
              type="button"
              className="chat-close-btn"
              onClick={onClose}
              title="Закрыть чат"
              aria-label="Закрыть чат"
            >
              <CloseIcon size={18} />
            </button>
          )}
        </header>

        <div className="chat-messages-wrap">
          <div
            ref={listRef}
            className="chat-messages"
            onScroll={handleListScroll}
          >
            {messages.length === 0 ? (
              <div className="chat-empty-state">
                <span className="chat-empty-title">Сообщений пока нет</span>
                <span className="chat-empty-hint">
                  Напишите участникам или перетащите файл
                </span>
              </div>
            ) : (
              messages.map((msg, idx) => {
                const prevMsg = idx > 0 ? messages[idx - 1] : null
                const grouped = isGroupedMessage(prevMsg, msg)
                const isOwn = Boolean(myPeerId && msg.peer_id === myPeerId)
                const timeLabel = formatMessageTime(msg.created_at)
                const attachments = Array.isArray(msg.attachments) ? msg.attachments : []

                return (
                  <article
                    key={msg.id}
                    className={`chat-message${isOwn ? ' is-own' : ''}${grouped ? ' is-grouped' : ''}`}
                    onContextMenu={(e) => openContextMenu(e, { message: msg, isOwn })}
                  >
                    {!grouped && (
                      <div className="chat-message-meta">
                        <span className="chat-message-author">
                          {msg.sender_name || 'Участник'}
                          {isOwn ? ' (Вы)' : ''}
                        </span>
                        {timeLabel && <time className="chat-message-time">{timeLabel}</time>}
                      </div>
                    )}

                    {msg.text && (
                      <p className="chat-message-text">{renderMessageText(msg.text)}</p>
                    )}

                    {attachments.length > 0 && (
                      <div className="chat-attachments">
                        {attachments.map((att) => {
                          const previewKind = getAttachmentPreviewKind(att.content_type)
                          const extBadge = getFileExtension(att.filename)

                          if (previewKind === 'image' && att.download_url) {
                            return (
                              <div
                                key={att.id}
                                className="chat-attachment-media"
                                onContextMenu={(e) =>
                                  openContextMenu(e, { message: msg, attachment: att, isOwn })
                                }
                              >
                                <button
                                  type="button"
                                  className="chat-attachment-preview-btn"
                                  onClick={() => openLightbox(att.id)}
                                  title={`Открыть ${att.filename}`}
                                  aria-label={`Открыть ${att.filename} на весь экран`}
                                >
                                  <img
                                    className="chat-attachment-preview"
                                    src={att.download_url}
                                    alt={att.filename}
                                    loading="lazy"
                                  />
                                </button>
                              </div>
                            )
                          }

                          if (previewKind === 'video' && att.download_url) {
                            return (
                              <ChatVideoPlayer
                                key={att.id}
                                attachment={att}
                                onOpenFullscreen={(mediaState) => openLightbox(att.id, mediaState)}
                                onContextMenu={(e) =>
                                  openContextMenu(e, { message: msg, attachment: att, isOwn })
                                }
                              />
                            )
                          }

                          if (previewKind === 'audio' && att.download_url) {
                            return (
                              <div
                                key={att.id}
                                className="chat-attachment-audio-card"
                                onContextMenu={(e) =>
                                  openContextMenu(e, { message: msg, attachment: att, isOwn })
                                }
                              >
                                <div className="chat-attachment-audio-top">
                                  <div className="chat-attachment-info">
                                    <span className="chat-attachment-name">{att.filename}</span>
                                    <span className="chat-attachment-size">
                                      {formatFileSize(att.size_bytes)}
                                    </span>
                                  </div>
                                  <a
                                    className="chat-attachment-download-btn"
                                    href={att.download_url}
                                    download={att.filename}
                                    title={`Скачать ${att.filename}`}
                                    aria-label={`Скачать ${att.filename}`}
                                  >
                                    <DownloadIcon size={15} />
                                  </a>
                                </div>
                                <audio
                                  className="chat-attachment-audio"
                                  src={att.download_url}
                                  controls
                                  preload="metadata"
                                />
                              </div>
                            )
                          }

                          return (
                            <a
                              key={att.id}
                              className="chat-attachment-card"
                              href={att.download_url}
                              download={att.filename}
                              title={`Скачать ${att.filename}`}
                              onContextMenu={(e) =>
                                openContextMenu(e, { message: msg, attachment: att, isOwn })
                              }
                            >
                              {extBadge ? (
                                <span className="chat-file-ext-badge">{extBadge}</span>
                              ) : (
                                <FileIcon size={16} className="chat-attachment-icon" />
                              )}
                              <div className="chat-attachment-info">
                                <span className="chat-attachment-name">{att.filename}</span>
                                <span className="chat-attachment-size">
                                  {formatFileSize(att.size_bytes)}
                                </span>
                              </div>
                              <DownloadIcon size={15} className="chat-attachment-download-icon" />
                            </a>
                          )
                        })}
                      </div>
                    )}

                    {grouped && timeLabel && (
                      <time className="chat-message-time is-inline">{timeLabel}</time>
                    )}
                  </article>
                )
              })
            )}
          </div>

          {showScrollBottom && (
            <button
              type="button"
              className="chat-scroll-bottom-btn"
              onClick={() => scrollToBottom('smooth')}
              title="К последним сообщениям"
              aria-label="К последним сообщениям"
            >
              <ChevronDownIcon size={18} />
            </button>
          )}
        </div>

        {isDragging && (
          <div className="chat-drop-overlay" aria-hidden="true">
            <span>Перетащите файлы сюда</span>
          </div>
        )}

        <form className="chat-composer" onSubmit={handleFormSubmit} onPaste={handlePaste}>
          {displayedError && (
            <div className="chat-error-banner" role="alert">
              {displayedError}
            </div>
          )}

          {stagedFiles.length > 0 && (
            <div className="chat-staged-list">
              {stagedFiles.map((item) => (
                <div key={item.id} className="chat-staged-chip">
                  {item.previewUrl ? (
                    <img
                      className="chat-staged-thumb"
                      src={item.previewUrl}
                      alt={item.file.name}
                    />
                  ) : (
                    <FileIcon size={14} className="chat-staged-icon" />
                  )}
                  <span className="chat-staged-name" title={item.file.name}>
                    {item.file.name}
                  </span>
                  <span className="chat-staged-size">
                    {formatFileSize(item.file.size)}
                  </span>
                  <button
                    type="button"
                    className="chat-staged-remove"
                    onClick={() => removeStagedFile(item.id)}
                    disabled={sending}
                    aria-label={`Удалить файл ${item.file.name}`}
                    title="Удалить файл"
                  >
                    <CloseIcon size={12} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="chat-composer-box">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              className="chat-file-input"
              onChange={handleFileInputChange}
              disabled={disabled || sending}
              aria-label="Выбрать файлы"
            />
            <button
              type="button"
              className="chat-attach-btn"
              onClick={() => fileInputRef.current?.click()}
              disabled={disabled || sending}
              title="Прикрепить файлы"
              aria-label="Прикрепить файлы"
            >
              <PaperclipIcon size={18} />
            </button>

            <textarea
              ref={textareaRef}
              className="chat-textarea"
              rows={1}
              placeholder={disabled ? 'Чат недоступен' : 'Сообщение…'}
              value={draft}
              disabled={disabled || sending}
              onChange={(e) => {
                setDraft(e.target.value)
                if (validationError) setValidationError(null)
              }}
              onKeyDown={handleTextareaKeyDown}
            />

            <button
              type="submit"
              className="chat-send-btn"
              disabled={!canSubmit}
              title={sending ? 'Отправка…' : 'Отправить'}
              aria-label={sending ? 'Отправка…' : 'Отправить'}
            >
              {sending ? <span className="chat-send-spinner" /> : <SendIcon size={17} />}
            </button>
          </div>
        </form>
      </aside>
      {contextMenuNode}
      {lightboxNode}
    </>
  )
}
