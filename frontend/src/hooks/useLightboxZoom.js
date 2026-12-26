import { useCallback, useEffect, useRef, useState } from 'react'

export const LIGHTBOX_MIN_ZOOM = 1
export const LIGHTBOX_MAX_ZOOM = 4

function clampZoomValue(raw) {
  return Math.round(Math.max(LIGHTBOX_MIN_ZOOM, Math.min(LIGHTBOX_MAX_ZOOM, raw)) * 100) / 100
}

export function useLightboxZoom({ enabled = true, resetKey = null, rootRef, stageRef }) {
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [dragging, setDragging] = useState(false)

  const zoomRef = useRef(1)
  const panRef = useRef({ x: 0, y: 0 })
  const dragRef = useRef(null)
  const draggedRef = useRef(false)
  const pinchRef = useRef(null)
  const gestureRef = useRef(null)

  const clampPan = useCallback((nextPan, nextZoom) => {
    if (nextZoom <= 1) return { x: 0, y: 0 }
    const rect = stageRef?.current?.getBoundingClientRect?.()
    if (!rect || !rect.width || !rect.height) return nextPan
    const maxX = Math.max(0, (rect.width * (nextZoom - 1)) / 2)
    const maxY = Math.max(0, (rect.height * (nextZoom - 1)) / 2)
    return {
      x: Math.max(-maxX, Math.min(maxX, nextPan.x)),
      y: Math.max(-maxY, Math.min(maxY, nextPan.y)),
    }
  }, [stageRef])

  const applyZoom = useCallback((nextRaw) => {
    const next = clampZoomValue(nextRaw)
    const nextPan = clampPan(panRef.current, next)
    zoomRef.current = next
    panRef.current = nextPan
    setZoom(next)
    setPan(nextPan)
  }, [clampPan])

  const zoomIn = useCallback(() => {
    applyZoom(zoomRef.current + 0.5)
  }, [applyZoom])

  const zoomOut = useCallback(() => {
    applyZoom(zoomRef.current - 0.5)
  }, [applyZoom])

  const resetZoom = useCallback(() => {
    zoomRef.current = 1
    panRef.current = { x: 0, y: 0 }
    dragRef.current = null
    draggedRef.current = false
    pinchRef.current = null
    gestureRef.current = null
    setZoom(1)
    setPan({ x: 0, y: 0 })
    setDragging(false)
  }, [])

  useEffect(() => {
    resetZoom()
  }, [enabled, resetKey, resetZoom])

  useEffect(() => {
    if (!enabled) return undefined
    const rootEl = rootRef?.current || stageRef?.current
    const stageEl = stageRef?.current
    const cleanups = []

    if (typeof rootEl?.addEventListener === 'function') {
      const handleNativeWheel = (e) => {
        e.preventDefault?.()
        if (e.ctrlKey || e.metaKey) {
          let dy = Number(e.deltaY) || 0
          if (e.deltaMode === 1) dy *= 16
          else if (e.deltaMode === 2) dy *= 100
          const clamped = Math.max(-25, Math.min(25, dy))
          if (clamped === 0) return
          applyZoom(zoomRef.current * Math.exp(-clamped * 0.01))
          return
        }
        const dy = Number(e.deltaY) || 0
        if (!dy) return
        if (e.deltaMode === 0 && Math.abs(dy) < 40) {
          applyZoom(zoomRef.current * Math.exp(-dy * 0.005))
        } else {
          applyZoom(zoomRef.current + (dy < 0 ? 0.25 : -0.25))
        }
      }

      const handleGestureStart = (e) => {
        e.preventDefault?.()
        gestureRef.current = { startZoom: zoomRef.current }
      }

      const handleGestureChange = (e) => {
        e.preventDefault?.()
        if (!gestureRef.current) return
        const scale = Number(e.scale)
        if (Number.isFinite(scale) && scale > 0) {
          applyZoom(gestureRef.current.startZoom * scale)
        }
      }

      const handleGestureEnd = (e) => {
        e.preventDefault?.()
        gestureRef.current = null
      }

      rootEl.addEventListener('wheel', handleNativeWheel, { passive: false })
      rootEl.addEventListener('gesturestart', handleGestureStart, { passive: false })
      rootEl.addEventListener('gesturechange', handleGestureChange, { passive: false })
      rootEl.addEventListener('gestureend', handleGestureEnd, { passive: false })
      cleanups.push(() => {
        rootEl.removeEventListener?.('wheel', handleNativeWheel)
        rootEl.removeEventListener?.('gesturestart', handleGestureStart)
        rootEl.removeEventListener?.('gesturechange', handleGestureChange)
        rootEl.removeEventListener?.('gestureend', handleGestureEnd)
      })
    }

    if (typeof stageEl?.addEventListener === 'function') {
      const handleTouchStart = (e) => {
        if (e.touches?.length !== 2) return
        const [a, b] = e.touches
        dragRef.current = null
        setDragging(false)
        pinchRef.current = {
          dist: Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY),
          startZoom: zoomRef.current,
        }
      }

      const handleTouchMove = (e) => {
        if (!pinchRef.current || e.touches?.length !== 2) return
        e.preventDefault?.()
        const [a, b] = e.touches
        const dist = Math.hypot(b.clientX - a.clientX, b.clientY - a.clientY)
        if (pinchRef.current.dist > 0) {
          applyZoom(pinchRef.current.startZoom * (dist / pinchRef.current.dist))
        }
      }

      const handleTouchEnd = (e) => {
        if (!e.touches || e.touches.length < 2) {
          pinchRef.current = null
        }
      }

      stageEl.addEventListener('touchstart', handleTouchStart, { passive: true })
      stageEl.addEventListener('touchmove', handleTouchMove, { passive: false })
      stageEl.addEventListener('touchend', handleTouchEnd, { passive: true })
      stageEl.addEventListener('touchcancel', handleTouchEnd, { passive: true })
      cleanups.push(() => {
        stageEl.removeEventListener?.('touchstart', handleTouchStart)
        stageEl.removeEventListener?.('touchmove', handleTouchMove)
        stageEl.removeEventListener?.('touchend', handleTouchEnd)
        stageEl.removeEventListener?.('touchcancel', handleTouchEnd)
      })
    }

    if (typeof window?.addEventListener === 'function') {
      const handleKeyDown = (e) => {
        if (e.key === '+' || e.key === '=') {
          e.preventDefault?.()
          zoomIn()
        } else if (e.key === '-') {
          e.preventDefault?.()
          zoomOut()
        } else if (e.key === '0') {
          e.preventDefault?.()
          resetZoom()
        }
      }

      const handleResize = () => {
        if (zoomRef.current <= 1) return
        const nextPan = clampPan(panRef.current, zoomRef.current)
        panRef.current = nextPan
        setPan(nextPan)
      }

      window.addEventListener('keydown', handleKeyDown)
      window.addEventListener('resize', handleResize)
      cleanups.push(() => {
        window.removeEventListener('keydown', handleKeyDown)
        window.removeEventListener('resize', handleResize)
      })
    }

    return () => {
      for (const cleanup of cleanups) cleanup()
    }
  }, [enabled, resetKey, rootRef, stageRef, applyZoom, zoomIn, zoomOut, resetZoom, clampPan])

  const handleDoubleClick = useCallback((e) => {
    if (!enabled) return
    e?.stopPropagation?.()
    if (zoomRef.current > 1) {
      resetZoom()
    } else {
      applyZoom(2)
    }
  }, [enabled, resetZoom, applyZoom])

  const handlePointerDown = useCallback((e) => {
    if (!enabled || zoomRef.current <= 1) return
    if (e.button != null && e.button !== 0) return
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      originX: panRef.current.x,
      originY: panRef.current.y,
    }
    draggedRef.current = false
    setDragging(true)
    e.currentTarget?.setPointerCapture?.(e.pointerId)
  }, [enabled])

  const handlePointerMove = useCallback((e) => {
    const state = dragRef.current
    if (!state) return
    const dx = e.clientX - state.startX
    const dy = e.clientY - state.startY
    if (Math.hypot(dx, dy) > 4) draggedRef.current = true
    const nextPan = clampPan({ x: state.originX + dx, y: state.originY + dy }, zoomRef.current)
    panRef.current = nextPan
    setPan(nextPan)
  }, [clampPan])

  const handlePointerUp = useCallback(() => {
    if (!dragRef.current) return
    dragRef.current = null
    setDragging(false)
  }, [])

  const consumeDragged = useCallback(() => {
    if (!draggedRef.current) return false
    draggedRef.current = false
    return true
  }, [])

  return {
    zoom,
    pan,
    dragging,
    zoomIn,
    zoomOut,
    resetZoom,
    applyZoom,
    handleDoubleClick,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    consumeDragged,
  }
}
