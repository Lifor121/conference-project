import { describe, it, mock, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

function createHookHarness() {
  let stateSlots = []
  let effectSlots = []
  let cursor = { state: 0, effect: 0 }
  let renderFn = null
  let latestResult = null
  let mounted = false

  function depsChanged(prev, next) {
    if (!prev || !next) return true
    if (prev.length !== next.length) return true
    for (let i = 0; i < prev.length; i += 1) {
      if (!Object.is(prev[i], next[i])) return true
    }
    return false
  }

  function runRender() {
    if (!mounted) return
    cursor = { state: 0, effect: 0 }
    latestResult = renderFn()
    for (const slot of effectSlots) {
      if (slot.pending) {
        slot.pending = false
        slot.cleanup?.()
        slot.cleanup = slot.fn() ?? null
      }
    }
  }

  const reactMock = {
    useState(initial) {
      const idx = cursor.state++
      if (!(idx in stateSlots)) {
        stateSlots[idx] = typeof initial === 'function' ? initial() : initial
      }
      const setState = (updater) => {
        const next = typeof updater === 'function' ? updater(stateSlots[idx]) : updater
        if (!Object.is(stateSlots[idx], next)) {
          stateSlots[idx] = next
          if (mounted) queueMicrotask(runRender)
        }
      }
      return [stateSlots[idx], setState]
    },
    useEffect(fn, deps) {
      const idx = cursor.effect++
      const prev = effectSlots[idx]
      if (!prev) {
        effectSlots[idx] = { fn, deps, pending: true, cleanup: null }
      } else if (depsChanged(prev.deps, deps)) {
        prev.fn = fn
        prev.deps = deps
        prev.pending = true
      }
    },
  }

  return {
    reactMock,
    mount(fn) {
      stateSlots = []
      effectSlots = []
      renderFn = fn
      mounted = true
      runRender()
      return {
        get current() { return latestResult },
        unmount() {
          mounted = false
          for (const slot of effectSlots) {
            slot.cleanup?.()
            slot.cleanup = null
          }
        },
      }
    },
  }
}

const harness = createHookHarness()
mock.module('react', { exports: harness.reactMock })

const { getSavedTheme, applyTheme, useTheme } = await import('../src/theme.js')

let env = {}

function setupDom({ prefersDark = false, throwStorage = false } = {}) {
  const storage = new Map()
  const attrs = new Map()
  const setAttrCalls = []

  Object.defineProperty(globalThis, 'localStorage', {
    value: {
      getItem: (k) => {
        if (throwStorage) throw new Error('SecurityError')
        return storage.get(k) ?? null
      },
      setItem: (k, v) => {
        if (throwStorage) throw new Error('SecurityError')
        storage.set(k, String(v))
      },
    },
    configurable: true,
  })

  globalThis.document = {
    documentElement: {
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => {
        setAttrCalls.push({ k, v })
        attrs.set(k, String(v))
      },
    },
  }

  globalThis.window = {
    matchMedia: () => ({
      matches: prefersDark,
      addEventListener() {},
      removeEventListener() {},
    }),
  }

  env = { storage, attrs, setAttrCalls }
}

describe('theme & FOUC inline script', () => {
  beforeEach(() => setupDom())

  it('getSavedTheme reads pettyconf:theme, falls back to vc:theme, normalizes invalid values, and survives blocked storage (M7 #4)', () => {
    assert.equal(getSavedTheme(), 'system')

    env.storage.set('vc:theme', 'light')
    assert.equal(getSavedTheme(), 'light')

    env.storage.set('pettyconf:theme', 'dark')
    assert.equal(getSavedTheme(), 'dark')

    env.storage.set('pettyconf:theme', 'invalid-theme')
    assert.equal(getSavedTheme(), 'system')

    setupDom({ throwStorage: true })
    assert.equal(getSavedTheme(), 'system')
  })

  it('useTheme.setTheme writes pettyconf:theme and calls setAttribute once per change without redundant applyTheme (M7 #4)', async () => {
    const h = harness.mount(() => useTheme())
    assert.equal(env.setAttrCalls.length, 1)
    assert.equal(env.setAttrCalls[0].v, 'light')

    h.current.setTheme('dark')
    assert.equal(env.storage.get('pettyconf:theme'), 'dark')
    assert.equal(env.storage.has('vc:theme'), false)
    await Promise.resolve()
    // Только один вызов из useEffect (без дублирования в setTheme)
    assert.equal(env.setAttrCalls.length, 2)
    assert.equal(env.setAttrCalls[1].v, 'dark')

    // Повторное применение той же темы не дёргает DOM лишний раз
    applyTheme('dark')
    assert.equal(env.setAttrCalls.length, 2)

    h.unmount()
  })

  it('index.html inline head script sets data-theme synchronously before React and handles blocked storage (M7 #4)', () => {
    const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8')
    const match = html.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>[\s\S]*?<\/head>/)
    assert.ok(match, 'expected inline <script> inside <head>')
    const inlineCode = match[1]

    setupDom({ prefersDark: false })
    env.storage.set('pettyconf:theme', 'dark')
    vm.runInNewContext(inlineCode, {
      localStorage: globalThis.localStorage,
      window: globalThis.window,
      document: globalThis.document,
    })
    assert.equal(env.attrs.get('data-theme'), 'dark')

    setupDom({ prefersDark: true })
    env.storage.set('pettyconf:theme', 'bogus')
    vm.runInNewContext(inlineCode, {
      localStorage: globalThis.localStorage,
      window: globalThis.window,
      document: globalThis.document,
    })
    assert.equal(env.attrs.get('data-theme'), 'dark')

    setupDom({ prefersDark: true, throwStorage: true })
    assert.doesNotThrow(() => {
      vm.runInNewContext(inlineCode, {
        localStorage: globalThis.localStorage,
        window: globalThis.window,
        document: globalThis.document,
      })
    })
    assert.equal(env.attrs.get('data-theme'), 'dark')

    setupDom({ prefersDark: false, throwStorage: true })
    assert.doesNotThrow(() => {
      vm.runInNewContext(inlineCode, {
        localStorage: globalThis.localStorage,
        window: globalThis.window,
        document: globalThis.document,
      })
    })
    assert.equal(env.attrs.get('data-theme'), 'light')
  })
})
