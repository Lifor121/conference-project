const config = require('./config');
const { Room } = require('./Room');

const rooms = new Map();

function getRoom(roomId) {
  const room = rooms.get(roomId);
  return room && !room.closed ? room : null;
}

async function getOrCreateRoom(roomId, workerPool) {
  let room = rooms.get(roomId);
  if (!room || room.closed) {
    rooms.delete(roomId);
    room = new Room({ roomId, worker: workerPool.next(), maxPeers: config.app.maxPeersPerRoom });
    room.onClosed = () => {
      if (rooms.get(roomId) === room) rooms.delete(roomId);
    };
    rooms.set(roomId, room);
    try {
      await room.init();
    } catch (err) {
      // не оставляем неинициализированную комнату в карте при сбое createRouter
      if (rooms.get(roomId) === room) rooms.delete(roomId);
      room.close();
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

module.exports = { getOrCreateRoom, getRoom, roomStats, checkAllRoomsMediaHealth };
