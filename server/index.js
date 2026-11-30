// CircleWatch room server.
// Handles room codes, who is in each room, and relays messages.
// It never sees or carries the movie itself.

const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 8080;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const COLORS = ['#F5B84B', '#6E8BFF', '#E57AB8', '#5FD0C8', '#B48CFF', '#FF8A65', '#9CCC65', '#4FC3F7'];
const MAX_MEMBERS = 8;

/** @type {Map<string, {code:string, hostId:string, movie:object, members:Map<string, any>}>} */
const rooms = new Map();
let nextId = 1;

function makeCode() {
  let code;
  do {
    let s = '';
    for (let i = 0; i < 6; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
    code = `${s.slice(0, 3)}-${s.slice(3)}`;
  } while (rooms.has(code));
  return code;
}

function normalizeCode(input) {
  const s = String(input || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return s.length === 6 ? `${s.slice(0, 3)}-${s.slice(3)}` : null;
}

function cleanName(name) {
  return String(name || '').trim().slice(0, 24) || 'Guest';
}

function send(ws, msg) {
  if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function roomView(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    movie: room.movie,
    members: [...room.members.values()].map(({ id, name, color, progress }) => ({ id, name, color, progress })),
  };
}

function broadcast(room, msg, exceptId) {
  for (const m of room.members.values()) if (m.id !== exceptId) send(m.ws, msg);
}

function broadcastRoom(room) {
  broadcast(room, { t: 'room', room: roomView(room) });
}

function addMember(room, ws, name, progress) {
  const used = new Set([...room.members.values()].map((m) => m.color));
  const color = COLORS.find((c) => !used.has(c)) || COLORS[room.members.size % COLORS.length];
  const member = { id: String(nextId++), name: cleanName(name), color, progress, ws };
  room.members.set(member.id, member);
  ws.member = member;
  ws.room = room;
  return member;
}

function leave(ws) {
  const room = ws.room;
  if (!room) return;
  room.members.delete(ws.member.id);
  ws.room = null;
  if (ws.member.id === room.hostId) {
    broadcast(room, { t: 'closed', reason: 'The host left the room.' });
    for (const m of room.members.values()) m.ws.room = null;
    rooms.delete(room.code);
  } else {
    broadcastRoom(room);
  }
}

function handle(ws, msg) {
  switch (msg.t) {
    case 'create': {
      if (ws.room) leave(ws);
      const movie = msg.movie || {};
      const room = {
        code: makeCode(),
        movie: { name: String(movie.name || 'Untitled').slice(0, 200), size: Number(movie.size) || 0 },
        members: new Map(),
      };
      const me = addMember(room, ws, msg.name, 100);
      room.hostId = me.id;
      rooms.set(room.code, room);
      send(ws, { t: 'joined', you: me.id, room: roomView(room) });
      break;
    }
    case 'join': {
      const code = normalizeCode(msg.code);
      const room = code && rooms.get(code);
      if (!room) return send(ws, { t: 'error', msg: "That room code doesn't exist. Check it and try again." });
      if (room.members.size >= MAX_MEMBERS) return send(ws, { t: 'error', msg: 'That room is full.' });
      if (ws.room) leave(ws);
      const me = addMember(room, ws, msg.name, 0);
      send(ws, { t: 'joined', you: me.id, room: roomView(room) });
      broadcastRoom(room);
      break;
    }
    case 'progress': {
      if (!ws.room) return;
      ws.member.progress = Math.max(0, Math.min(100, Number(msg.pct) || 0));
      broadcastRoom(ws.room);
      break;
    }
    case 'leave':
      leave(ws);
      break;
    default:
      // Anything else (connection setup, sync, chat) is relayed: to one member if `to`
      // is set, otherwise to everyone else in the room.
      if (!ws.room || typeof msg.t !== 'string') return;
      if (msg.to !== undefined) {
        const target = ws.room.members.get(String(msg.to));
        if (target) send(target.ws, { ...msg, from: ws.member.id });
      } else {
        broadcast(ws.room, { ...msg, from: ws.member.id }, ws.member.id);
      }
  }
}

const wss = new WebSocketServer({ port: PORT, maxPayload: 64 * 1024 });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('message', (data) => {
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    if (msg && typeof msg === 'object') handle(ws, msg);
  });
  ws.on('close', () => leave(ws));
});

// Drop connections that silently died (closed laptop, lost Wi-Fi).
setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 15000);

console.log(`CircleWatch server listening on port ${PORT}`);
