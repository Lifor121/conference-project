import { useEffect, useRef } from 'react'

const GUARD_KEY = '__pettyconfBackGuard'

let guardSeq = 0
let activeGuardId = null
let ignoringPop = false

function canUseHistory() {
  return (
    typeof window !== 'undefined' &&
    typeof window.history?.pushState === 'function' &&
    typeof window.addEventListener === 'function'
  )
}

function pushGuard(guardId) {
  const nextState = { ...(window.history.state || {}), [GUARD_KEY]: guardId }
  window.history.pushState(nextState, '')
}

export function useBackNavigation({ enabled = true, onBack }) {
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack

  useEffect(() => {
    if (!enabled || !canUseHistory()) return undefined

    const currentGuard = window.history.state?.[GUARD_KEY]
    const guardId = currentGuard || `pc-back-${++guardSeq}`
    let exitedViaPop = false
    activeGuardId = guardId

    if (currentGuard !== guardId) {
      pushGuard(guardId)
    }

    function handlePopState() {
      if (ignoringPop) {
        ignoringPop = false
        return
      }
      if (activeGuardId !== guardId) return

      const keepGuard = onBackRef.current?.()
      if (keepGuard === true) {
        pushGuard(guardId)
      } else {
        exitedViaPop = true
        activeGuardId = null
      }
    }

    window.addEventListener('popstate', handlePopState)

    return () => {
      window.removeEventListener('popstate', handlePopState)
      if (exitedViaPop) return
      if (activeGuardId === guardId) {
        activeGuardId = null
      }
      queueMicrotask(() => {
        if (activeGuardId === guardId) return
        if (window.history.state?.[GUARD_KEY] === guardId && typeof window.history.back === 'function') {
          ignoringPop = true
          window.history.back()
        }
      })
    }
  }, [enabled])
}
