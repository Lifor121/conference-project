const config = require('./config');

async function validateRoomForJoin(roomId) {
  let res;
  try {
    res = await fetch(`${config.backendUrl}/api/rooms/${encodeURIComponent(roomId)}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    const err = new Error('Backend unavailable');
    err.code = 'backend_unavailable';
    throw err;
  }

  if (res.status === 404) {
    const err = new Error('Room not found');
    err.code = 'room_not_found';
    throw err;
  }
  if (!res.ok) throw new Error(`Backend error: HTTP ${res.status}`);

  const room = await res.json();
  if (!room.is_active) {
    const err = new Error('Room is closed');
    err.code = 'room_closed';
    throw err;
  }
  return room;
}

const CLOSE_RETRY_BACKOFF_MS = [200, 500];

async function closeRoomInBackend(roomId) {
  const url = `${config.backendUrl}/api/rooms/${encodeURIComponent(roomId)}`;
  let lastError = null;

  for (let attempt = 0; attempt <= CLOSE_RETRY_BACKOFF_MS.length; attempt += 1) {
    try {
      const res = await fetch(url, {
        method: 'DELETE',
        signal: AbortSignal.timeout(3000),
      });
      if (res.ok || res.status === 404 || res.status === 410) {
        return;
      }
      if (res.status < 500) {
        console.warn(`[backend] DELETE room ${roomId} returned HTTP ${res.status}`);
        return;
      }
      lastError = new Error(`Backend error: HTTP ${res.status}`);
    } catch (err) {
      lastError = err;
    }

    if (attempt < CLOSE_RETRY_BACKOFF_MS.length) {
      await new Promise((resolve) => setTimeout(resolve, CLOSE_RETRY_BACKOFF_MS[attempt]));
    }
  }

  console.error(
    `[backend] failed to close room ${roomId} after ${CLOSE_RETRY_BACKOFF_MS.length + 1} attempts: ${lastError?.message || 'unknown error'}`,
  );
}

module.exports = { validateRoomForJoin, closeRoomInBackend };
