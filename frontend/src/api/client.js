async function request(path, options = {}) {
  const isFormData = typeof FormData !== 'undefined' && options.body instanceof FormData
  const headers = {
    ...(isFormData ? {} : { 'Content-Type': 'application/json' }),
    ...options.headers,
  }
  let res
  try {
    res = await fetch(path, {
      ...options,
      headers,
    })
  } catch {
    throw new Error('Сервер недоступен')
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}))
    const fallback = res.status === 413 ? 'Файл слишком большой' : `HTTP ${res.status}`
    const detail =
      typeof body.detail === 'string'
        ? body.detail
        : body.detail != null
          ? JSON.stringify(body.detail)
          : fallback
    throw new Error(detail)
  }
  return res.status === 204 ? null : res.json()
}

export const api = {
  createRoom: (name) =>
    request('/api/rooms', { method: 'POST', body: JSON.stringify({ name }) }),

  getRoomMessages: (roomId) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/messages`),

  uploadRoomFile: (roomId, file, peerId) => {
    const form = new FormData()
    form.append('file', file)
    form.append('peer_id', peerId)
    return request(`/api/rooms/${encodeURIComponent(roomId)}/files`, {
      method: 'POST',
      body: form,
    })
  },

  sendRoomMessage: (roomId, payload) =>
    request(`/api/rooms/${encodeURIComponent(roomId)}/messages`, {
      method: 'POST',
      body: JSON.stringify(payload),
    }),

  deleteRoomMessage: (roomId, messageId, peerId) =>
    request(
      `/api/rooms/${encodeURIComponent(roomId)}/messages/${encodeURIComponent(messageId)}?peer_id=${encodeURIComponent(peerId)}`,
      { method: 'DELETE' },
    ),

  getRoomFileUrl: (roomId, fileId) =>
    `/api/rooms/${encodeURIComponent(roomId)}/files/${encodeURIComponent(fileId)}`,
}
