import { useEffect, useState } from 'react'

const THEME_KEY = 'pettyconf:theme' // 'system' | 'light' | 'dark'
const VALID_THEMES = new Set(['system', 'light', 'dark'])

export function getSavedTheme() {
  try {
    const saved = localStorage.getItem(THEME_KEY) || localStorage.getItem('vc:theme') || 'system'
    return VALID_THEMES.has(saved) ? saved : 'system'
  } catch {
    return 'system'
  }
}

export function applyTheme(theme) {
  const safeTheme = VALID_THEMES.has(theme) ? theme : 'system'
  let effectiveTheme = safeTheme
  if (safeTheme === 'system') {
    effectiveTheme = window.matchMedia?.('(prefers-color-scheme: dark)').matches
      ? 'dark'
      : 'light'
  }
  if (document.documentElement.getAttribute('data-theme') !== effectiveTheme) {
    document.documentElement.setAttribute('data-theme', effectiveTheme)
  }
}

export function useTheme() {
  const [theme, setThemeState] = useState(getSavedTheme)

  useEffect(() => {
    applyTheme(theme)

    if (theme !== 'system') return

    const mql = window.matchMedia('(prefers-color-scheme: dark)')
    const handler = () => applyTheme('system')
    mql.addEventListener?.('change', handler)
    return () => mql.removeEventListener?.('change', handler)
  }, [theme])

  function setTheme(newTheme) {
    const safeTheme = VALID_THEMES.has(newTheme) ? newTheme : 'system'
    try {
      localStorage.setItem(THEME_KEY, safeTheme)
    } catch {
      // хранилище может быть заблокировано в приватном режиме
    }
    setThemeState(safeTheme)
  }

  function cycleTheme() {
    if (theme === 'system') setTheme('light')
    else if (theme === 'light') setTheme('dark')
    else setTheme('system')
  }

  return { theme, setTheme, cycleTheme }
}
