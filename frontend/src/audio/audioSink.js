let sharedCtx = null
let ctxRefCount = 0
const blockedControllers = new Set()
const listeners = new Set()

export function isAutoplayBlocked() {
  return blockedControllers.size > 0 || (ctxRefCount > 0 && sharedCtx?.state === 'suspended')
}

function notifyAutoplay() {
  const blocked = isAutoplayBlocked()
  for (const cb of [...listeners]) cb(blocked)
}

function onCtxStateChange() {
  notifyAutoplay()
}

export function subscribeAutoplayBlocked(cb) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

function acquireAudioContext() {
  if (typeof window === 'undefined') return null
  if (!sharedCtx || sharedCtx.state === 'closed') {
    const AudioCtx = window.AudioContext || window.webkitAudioContext
    if (!AudioCtx) return null
    try {
      sharedCtx = new AudioCtx()
      sharedCtx.addEventListener?.('statechange', onCtxStateChange)
    } catch {
      sharedCtx = null
      return null
    }
  }
  ctxRefCount += 1
  return sharedCtx
}

function releaseAudioContext() {
  ctxRefCount = Math.max(0, ctxRefCount - 1)
  if (ctxRefCount === 0 && sharedCtx) {
    const ctx = sharedCtx
    sharedCtx = null
    ctx.removeEventListener?.('statechange', onCtxStateChange)
    ctx.close?.().catch(() => {})
  }
  notifyAutoplay()
}

export function unlockAutoplayAudio() {
  if (sharedCtx && sharedCtx.state === 'suspended') {
    sharedCtx.resume().catch(() => {})
  }
  const attempts = [...blockedControllers].map((ctrl) => ctrl.unlockSync())
  notifyAutoplay()
  if (attempts.length > 0) {
    Promise.allSettled(attempts).then(() => notifyAutoplay())
  }
}

export function createAudioSinkController(el, track) {
  let disposed = false

  const ctrl = {
    elementBlocked: false,
    desiredMuted: false,
    usingWebAudio: false,
    ctx: null,
    sourceNode: null,
    gainNode: null,
    unlockSync() {
      if (disposed || !el) return Promise.resolve()
      ctrl.elementBlocked = false
      el.muted = ctrl.usingWebAudio ? true : ctrl.desiredMuted
      return Promise.resolve(el.play())
        .then(() => {
          blockedControllers.delete(ctrl)
        })
        .catch((err) => {
          if (disposed) return
          if (err?.name === 'AbortError') {
            if (el.paused) {
              ctrl.elementBlocked = true
              blockedControllers.add(ctrl)
              el.muted = true
            } else {
              ctrl.elementBlocked = false
              blockedControllers.delete(ctrl)
            }
            return
          }
          ctrl.elementBlocked = true
          blockedControllers.add(ctrl)
          el.muted = true
          Promise.resolve(el.play()).catch(() => {})
        })
    },
  }

  function teardownWebAudio() {
    if (ctrl.sourceNode) {
      try { ctrl.sourceNode.disconnect() } catch { /* уже отключён */ }
      ctrl.sourceNode = null
    }
    if (ctrl.gainNode) {
      try { ctrl.gainNode.disconnect() } catch { /* уже отключён */ }
      ctrl.gainNode = null
    }
    if (ctrl.ctx) {
      ctrl.ctx = null
      releaseAudioContext()
    }
    ctrl.usingWebAudio = false
  }

  function start() {
    if (disposed || !el || !track) return
    el.srcObject = new MediaStream([track])
    Promise.resolve(el.play())
      .then(() => {
        if (!disposed && ctrl.elementBlocked) {
          ctrl.elementBlocked = false
          blockedControllers.delete(ctrl)
          notifyAutoplay()
        }
      })
      .catch((err) => {
        if (disposed || err?.name === 'AbortError') return
        ctrl.elementBlocked = true
        blockedControllers.add(ctrl)
        // Автовоспроизведение со звуком запрещено — пробуем играть без звука до клика пользователя
        el.muted = true
        Promise.resolve(el.play()).catch(() => {})
        notifyAutoplay()
      })
  }

  function setLevel({ volume = 100, muted = false } = {}) {
    if (disposed || !el) return
    const isMuted = Boolean(muted)
    ctrl.desiredMuted = isMuted

    if (volume <= 100) {
      teardownWebAudio()
      el.volume = Math.max(0, Math.min(1, volume / 100))
      el.muted = isMuted || ctrl.elementBlocked
      return
    }

    // Усиление >100% невозможно через <audio>, поэтому переключаемся на общий Web Audio GainNode
    if (!ctrl.ctx && track) {
      const ctx = acquireAudioContext()
      if (ctx) {
        try {
          const source = ctx.createMediaStreamSource(new MediaStream([track]))
          const gain = ctx.createGain()
          source.connect(gain)
          gain.connect(ctx.destination)
          ctrl.ctx = ctx
          ctrl.sourceNode = source
          ctrl.gainNode = gain
          ctrl.usingWebAudio = true
        } catch {
          releaseAudioContext()
        }
      }
    }

    if (ctrl.ctx) {
      if (ctrl.ctx.state === 'suspended') {
        ctrl.ctx.resume().catch(() => {})
        queueMicrotask(notifyAutoplay)
      }
      // Звук идёт через Web Audio — глушим html-элемент во избежание дублирования
      el.muted = true
      if (ctrl.gainNode) {
        ctrl.gainNode.gain.value = isMuted ? 0 : Math.max(0, volume / 100)
      }
    } else {
      el.volume = Math.max(0, Math.min(1, volume / 100))
      el.muted = isMuted || ctrl.elementBlocked
    }
  }

  function destroy() {
    if (disposed) return
    disposed = true
    blockedControllers.delete(ctrl)
    teardownWebAudio()
    if (el) el.srcObject = null
    notifyAutoplay()
  }

  return { start, setLevel, destroy }
}
