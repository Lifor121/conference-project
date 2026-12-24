const config = require('./config');
const { Room } = require('./Room');
const { closeRoomInBackend } = require('./backend');

const rooms = new Map();
const closingRooms = new Map();

function getRoom(roomId) {
  const room = rooms.get(roomId);
  return room && !room.closed ? room : null;
}

async function waitForRoomClose(roomId) {
  while (closingRooms.has(roomId)) {
    await closingRooms.get(roomId);
  }
}

async function getOrCreateRoom(roomId, workerPool) {
  await waitForRoomClose(roomId);
  let room = rooms.get(roomId);
  if (!room || room.closed) {
    rooms.delete(roomId);
    room = new Room({ roomId, worker: workerPool.next(), maxPeers: config.app.maxPeersPerRoom });
    room.onClosed = ({ notifyBackend } = {}) => {
      if (rooms.get(roomId) === room) rooms.delete(roomId);
      if (notifyBackend) {
        const closePromise = closeRoomInBackend(roomId)
          .catch((err) => {
            console.error(`[room ${roomId}] closeRoomInBackend error: ${err.message}`);
          })
          .finally(() => {
            if (closingRooms.get(roomId) === closePromise) {
              closingRooms.delete(roomId);
            }
          });
        closingRooms.set(roomId, closePromise);
      }
    };
    rooms.set(roomId, room);
    try {
      await room.init();
    } catch (err) {
      // не оставляем неинициализированную комнату в карте при сбое createRouter
      if (rooms.get(roomId) === room) rooms.delete(roomId);
      room.close({ notifyBackend: false });
      throw err;
    }
    room.scheduleClose(); // если никто не завершит join — закрываем пустую комнату по таймауту
  } else {
    // параллельный join может прийти, пока init() первого ещё не завершился —
    // ждём тот же промис инициализации роутера
    await room.init();
  }
  return room;
}

function roomStats() {
  return [...rooms.values()].map((r) => ({ id: r.id, peers: r.peers.size }));
}

function checkAllRoomsMediaHealth() {
  for (const room of rooms.values()) room.checkMediaHealth();
}

module.exports = { getOrCreateRoom, getRoom, waitForRoomClose, roomStats, checkAllRoomsMediaHealth, closingRooms };
