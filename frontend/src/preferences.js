const MIC_ENABLED_KEY = 'pettyconf:micEnabled'
const CAMERA_ENABLED_KEY = 'pettyconf:cameraEnabled'
const CHAT_OPEN_KEY = 'pettyconf:chatOpen'
const CHAT_WIDTH_KEY = 'pettyconf:chatWidth'

function readStorage(key) {
  try {
    return typeof localStorage !== 'undefined' ? localStorage.getItem(key) : null
  } catch {
    return null
  }
}

function writeStorage(key, value) {
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(key, String(value))
    }
  } catch {
    // хранилище может быть заблокировано в приватном режиме
  }
}

function readBoolean(key, fallback) {
  const raw = readStorage(key)
  if (raw === 'true') return true
  if (raw === 'false') return false
  return fallback
}

export function getSavedMicEnabled() {
  return readBoolean(MIC_ENABLED_KEY, true)
}

export function setSavedMicEnabled(enabled) {
  writeStorage(MIC_ENABLED_KEY, Boolean(enabled))
}

export function getSavedCameraEnabled() {
  return readBoolean(CAMERA_ENABLED_KEY, true)
}

export function setSavedCameraEnabled(enabled) {
  writeStorage(CAMERA_ENABLED_KEY, Boolean(enabled))
}

export function getSavedChatOpen() {
  return readBoolean(CHAT_OPEN_KEY, false)
}

export function setSavedChatOpen(open) {
  writeStorage(CHAT_OPEN_KEY, Boolean(open))
}

export function getSavedChatWidthRaw() {
  return readStorage(CHAT_WIDTH_KEY)
}

export function setSavedChatWidth(width) {
  writeStorage(CHAT_WIDTH_KEY, width)
}
