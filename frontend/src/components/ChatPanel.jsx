import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ChatIcon,
  ChevronDownIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  CloseIcon,
  DownloadIcon,
  FileIcon,
  MaximizeIcon,
  PaperclipIcon,
  SendIcon,
} from './icons.jsx'

const DEFAULT_MAX_FILES = 5
const DEFAULT_MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024
const MAX_TEXT_LENGTH = 4000
const GROUP_WINDOW_MS = 3 * 60 * 1000
const SCROLL_BOTTOM_THRESHOLD_PX = 120
const AUTO_SCROLL_THRESHOLD_PX = 64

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

export default function ChatPanel({
  messages = [],
  myPeerId = '',
  sending = false,
  error = null,
  disabled = false,
  onSendMessage,
  onClose,
  maxFiles = DEFAULT_MAX_FILES,
  maxFileSizeBytes = DEFAULT_MAX_FILE_SIZE_BYTES,
}) {
  const [draft, setDraft] = useState('')
  const [stagedFiles, setStagedFiles] = useState([])
  const [validationError, setValidationError] = useState(null)
  const [isDragging, setIsDragging] = useState(false)
  const [lightboxId, setLightboxId] = useState(null)
  const [showScrollBottom, setShowScrollBottom] = useState(false)

  const listRef = useRef(null)
  const fileInputRef = useRef(null)
  const textareaRef = useRef(null)
  const fileSeqRef = useRef(0)
  const shouldAutoScrollRef = useRef(true)
  const stagedFilesRef = useRef([])
  stagedFilesRef.current = stagedFiles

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

  const closeLightbox = useCallback(() => {
    setLightboxId(null)
  }, [])

  const showPrevLightbox = useCallback(() => {
    if (lightboxItems.length < 2) return
    setLightboxId((curr) => {
      const idx = lightboxItems.findIndex((item) => item.id === curr)
      if (idx < 0) return curr
      const prevIdx = (idx - 1 + lightboxItems.length) % lightboxItems.length
      return lightboxItems[prevIdx].id
    })
  }, [lightboxItems])

  const showNextLightbox = useCallback(() => {
    if (lightboxItems.length < 2) return
    setLightboxId((curr) => {
      const idx = lightboxItems.findIndex((item) => item.id === curr)
      if (idx < 0) return curr
      const nextIdx = (idx + 1) % lightboxItems.length
      return lightboxItems[nextIdx].id
    })
  }, [lightboxItems])

  useEffect(() => {
    if (lightboxId && activeLightboxIndex === -1) {
      setLightboxId(null)
    }
  }, [lightboxId, activeLightboxIndex])

  useEffect(() => {
    if (!activeLightboxItem) return undefined
    if (typeof window?.addEventListener !== 'function') return undefined

    function handleKeyDown(e) {
      if (e.key === 'Escape') {
        e.preventDefault()
        closeLightbox()
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        showPrevLightbox()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        showNextLightbox()
      }
    }

    window.addEventListener('keydown', handleKeyDown)
    return () => window.removeEventListener('keydown', handleKeyDown)
  }, [activeLightboxItem, closeLightbox, showPrevLightbox, showNextLightbox])

  useEffect(() => {
    return () => {
      for (const item of stagedFilesRef.current) {
        safeRevokeObjectUrl(item.previewUrl)
      }
    }
  }, [])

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

  const displayedError = validationError || error
  const canSubmit = !disabled && !sending && (Boolean(draft.trim()) || stagedFiles.length > 0)
  const hasMultipleMedia = lightboxItems.length > 1

  const lightboxNode = activeLightboxItem ? (
    <div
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
        className="chat-lightbox-stage"
        onClick={closeLightbox}
      >
        {hasMultipleMedia && (
          <button
            type="button"
            className="chat-lightbox-nav is-prev"
            onClick={(e) => {
              e.stopPropagation()
              showPrevLightbox()
            }}
            title="Предыдущий файл"
            aria-label="Предыдущий файл"
          >
            <ChevronLeftIcon size={24} />
          </button>
        )}

        {activeLightboxItem.kind === 'video' ? (
          <video
            className="chat-lightbox-media"
            src={activeLightboxItem.url}
            controls
            autoPlay
            playsInline
            onClick={(e) => e.stopPropagation()}
          />
        ) : (
          <img
            className="chat-lightbox-media"
            src={activeLightboxItem.url}
            alt={activeLightboxItem.filename}
            onClick={(e) => e.stopPropagation()}
          />
        )}

        {hasMultipleMedia && (
          <button
            type="button"
            className="chat-lightbox-nav is-next"
            onClick={(e) => {
              e.stopPropagation()
              showNextLightbox()
            }}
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
        className={`chat-drawer${isDragging ? ' is-dragging' : ''}`}
        aria-label="Чат комнаты"
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <header className="chat-drawer-header">
          <div className="chat-drawer-title">
            <ChatIcon size={17} className="chat-header-icon" />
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
                <div className="chat-empty-icon">
                  <ChatIcon size={22} />
                </div>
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
                              <div key={att.id} className="chat-attachment-media">
                                <button
                                  type="button"
                                  className="chat-attachment-preview-btn"
                                  onClick={() => setLightboxId(att.id)}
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
                                <div className="chat-media-actions">
                                  <button
                                    type="button"
                                    className="chat-media-action-btn"
                                    onClick={() => setLightboxId(att.id)}
                                    title={`Развернуть ${att.filename}`}
                                    aria-label={`Развернуть ${att.filename}`}
                                  >
                                    <MaximizeIcon size={14} />
                                  </button>
                                  <a
                                    className="chat-media-action-btn"
                                    href={att.download_url}
                                    download={att.filename}
                                    title={`Скачать ${att.filename}`}
                                    aria-label={`Скачать ${att.filename}`}
                                  >
                                    <DownloadIcon size={14} />
                                  </a>
                                </div>
                              </div>
                            )
                          }

                          if (previewKind === 'video' && att.download_url) {
                            return (
                              <div key={att.id} className="chat-attachment-media is-video">
                                <video
                                  className="chat-attachment-video"
                                  src={att.download_url}
                                  controls
                                  preload="metadata"
                                  playsInline
                                />
                                <div className="chat-media-actions">
                                  <button
                                    type="button"
                                    className="chat-media-action-btn"
                                    onClick={() => setLightboxId(att.id)}
                                    title={`Развернуть ${att.filename}`}
                                    aria-label={`Развернуть ${att.filename}`}
                                  >
                                    <MaximizeIcon size={14} />
                                  </button>
                                  <a
                                    className="chat-media-action-btn"
                                    href={att.download_url}
                                    download={att.filename}
                                    title={`Скачать ${att.filename}`}
                                    aria-label={`Скачать ${att.filename}`}
                                  >
                                    <DownloadIcon size={14} />
                                  </a>
                                </div>
                              </div>
                            )
                          }

                          if (previewKind === 'audio' && att.download_url) {
                            return (
                              <div key={att.id} className="chat-attachment-audio-card">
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
      {lightboxNode}
    </>
  )
}
