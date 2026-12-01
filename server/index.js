// CircleWatch room server.
// Handles room codes, who is in each room, and relays messages.
// It never sees or carries the movie itself.

const crypto = require('node:crypto');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { WebSocketServer } = require('ws');
const { isValidMovie } = require('../app/videos');

const PORT = Number(process.env.PORT) || 8080;
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O, 1/I/L
const COLORS = ['#F5B84B', '#6E8BFF', '#E57AB8', '#5FD0C8', '#B48CFF', '#FF8A65', '#9CCC65', '#4FC3F7'];
const MAX_MEMBERS = 8;
// If someone's connection drops, keep their place this long so the app can reconnect.
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 45000;

// Wrong room codes allowed per address before it has to wait (stops code guessing).
const MAX_WRONG_CODES = 10;
const WRONG_CODE_WINDOW_MS = 10 * 60 * 1000;
// Behind a hosting provider's proxy, the visitor's address is in X-Forwarded-For.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

/** address -> { count, since } */
const wrongCodes = new Map();

function tooManyWrongCodes(ip) {
  const entry = wrongCodes.get(ip);
  if (!entry) return false;
  if (Date.now() - entry.since > WRONG_CODE_WINDOW_MS) {
    wrongCodes.delete(ip);
    return false;
  }
  return entry.count >= MAX_WRONG_CODES;
}

function recordWrongCode(ip) {
  const entry = wrongCodes.get(ip);
  if (!entry || Date.now() - entry.since > WRONG_CODE_WINDOW_MS) wrongCodes.set(ip, { count: 1, since: Date.now() });
  else entry.count++;
}

/** @type {Map<string, {code:string, hostId:string, movie:object, members:Map<string, any>}>} */
const rooms = new Map();
let nextId = 1;

function makeCode() {
  let code;
  do {
    let s = '';
    for (let i = 0; i < 6; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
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
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(msg));
}

function roomView(room) {
  return {
    code: room.code,
    hostId: room.hostId,
    movie: room.movie,
    playback: room.playback,
    hd: room.hd, // the 1080p version (4-second chunks), if there is one: { duration, segmentSeconds }
    length: room.length, // the movie's length in seconds, once the host's player knows it
    members: [...room.members.values()].map(({ id, name, color, progress, ready, device, ws }) => ({ id, name, color, progress, ready, device, away: !ws })),
  };
}

function broadcast(room, msg, exceptId) {
  for (const m of room.members.values()) if (m.id !== exceptId) send(m.ws, msg);
}

function broadcastRoom(room) {
  broadcast(room, { t: 'room', room: roomView(room) });
}

function addMember(room, ws, name, progress, device) {
  const used = new Set([...room.members.values()].map((m) => m.color));
  const color = COLORS.find((c) => !used.has(c)) || COLORS[room.members.size % COLORS.length];
  const member = {
    id: String(nextId++),
    name: cleanName(name),
    color,
    progress,
    ready: false,
    device: device === 'phone' ? 'phone' : 'pc', // phones watch the 1080p version
    ws,
    ip: ws.ip,
    token: crypto.randomBytes(16).toString('hex'), // lets this person reconnect to their place
    graceTimer: null,
  };
  room.members.set(member.id, member);
  ws.member = member;
  ws.room = room;
  return member;
}

// ---- Relay (TURN) for networks that block direct device-to-device connections ----
// Optional: with a Cloudflare Realtime TURN key in CF_TURN_KEY_ID and CF_TURN_API_TOKEN, the
// server hands out short-lived relay credentials. Devices still connect directly whenever they
// can; the relay is only used when that fails.
const STUN = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
let iceServers = STUN;
let iceFetchedAt = 0;

// Any other relay provider with fixed credentials (e.g. Metered's free Open Relay):
// TURN_URLS (comma-separated turn:/turns: addresses), TURN_USERNAME, TURN_CREDENTIAL.
function staticTurn() {
  const urls = String(process.env.TURN_URLS || '').split(',').map((u) => u.trim()).filter(Boolean);
  if (!urls.length || !process.env.TURN_USERNAME || !process.env.TURN_CREDENTIAL) return null;
  return { urls, username: process.env.TURN_USERNAME, credential: process.env.TURN_CREDENTIAL };
}
if (staticTurn()) {
  iceServers = [...STUN, staticTurn()];
  iceFetchedAt = Date.now();
}

async function refreshIceServers() {
  if (staticTurn()) return;
  const keyId = process.env.CF_TURN_KEY_ID;
  const token = process.env.CF_TURN_API_TOKEN;
  if (!keyId || !token) return;
  const base = `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(keyId)}/credentials`;
  const opts = { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ ttl: 86400 }) };
  try {
    let res = await fetch(`${base}/generate-ice-servers`, opts);
    if (res.status === 404) res = await fetch(`${base}/generate`, opts);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const body = await res.json();
    const list = Array.isArray(body.iceServers) ? body.iceServers : body.iceServers ? [body.iceServers] : [];
    if (!list.length) throw new Error('no servers in reply');
    iceServers = [...STUN, ...list];
    iceFetchedAt = Date.now();
    console.log(`Relay credentials ready (${list.length} entries)`);
  } catch (err) {
    console.error('Could not get relay credentials:', err.message);
  }
}
refreshIceServers();
setInterval(refreshIceServers, 6 * 3600 * 1000);

function joinedMessage(room, member) {
  return { t: 'joined', you: member.id, token: member.token, room: roomView(room), chat: room.chat, iceServers, relay: iceFetchedAt > 0 };
}

function removeMember(room, member) {
  clearTimeout(member.graceTimer);
  room.members.delete(member.id);
  if (member.ws) member.ws.room = null;
  if (member.id === room.hostId) {
    broadcast(room, { t: 'closed', reason: 'The host left the room.' });
    for (const m of room.members.values()) {
      clearTimeout(m.graceTimer);
      if (m.ws) m.ws.room = null;
    }
    rooms.delete(room.code);
  } else {
    broadcastRoom(room);
  }
}

function leave(ws) {
  if (ws.room) removeMember(ws.room, ws.member);
}

// The connection dropped without saying goodbye: hold their place for a while.
function disconnected(ws) {
  const room = ws.room;
  if (!room) return;
  const member = ws.member;
  if (member.ws !== ws) return; // already replaced by a newer connection
  member.ws = null;
  ws.room = null;
  broadcastRoom(room);
  member.graceTimer = setTimeout(() => {
    if (!member.ws && room.members.get(member.id) === member) removeMember(room, member);
  }, RECONNECT_GRACE_MS);
}

function handle(ws, msg) {
  switch (msg.t) {
    case 'create': {
      const m = msg.movie || {};
      const movie = {
        name: String(m.name || '').slice(0, 200),
        size: Number(m.size),
        // How friends get it: copy everything first, stream the file while it arrives, or
        // 'screen': the host's PC shares the playing movie live, like a screen share.
        mode: m.mode === 'stream' ? 'stream' : m.mode === 'screen' ? 'screen' : 'download',
        quality: m.quality === '1080p' ? '1080p' : 'original',
      };
      if (movie.quality === '1080p' && movie.mode !== 'screen') {
        // Friends need the length to know how many 4-second chunks there will be.
        const duration = Number(m.duration);
        if (!(duration > 0 && duration < 24 * 3600)) return send(ws, { t: 'error', msg: "Couldn't read the movie's length." });
        movie.mode = 'stream';
        movie.duration = duration;
        movie.segmentSeconds = 4;
      }
      if (!isValidMovie(movie)) return send(ws, { t: 'error', msg: 'Only video files can be shared.' });
      if (ws.room) leave(ws);
      const room = { code: makeCode(), movie, members: new Map(), banned: new Set(), playback: null, chat: [], hd: null, length: null };
      if (movie.quality === '1080p' && movie.mode === 'stream') room.hd ={ duration: movie.duration, segmentSeconds: 4 };
      const me = addMember(room, ws, msg.name, 100, msg.device);
      me.ready = true;
      room.hostId = me.id;
      rooms.set(room.code, room);
      send(ws, joinedMessage(room, me));
      break;
    }
    case 'join': {
      if (tooManyWrongCodes(ws.ip)) {
        return send(ws, { t: 'error', msg: 'Too many wrong room codes. Wait a few minutes and try again.' });
      }
      const code = normalizeCode(msg.code);
      const room = code && rooms.get(code);
      if (!room) {
        recordWrongCode(ws.ip);
        return send(ws, { t: 'error', msg: "That room code doesn't exist. Check it and try again." });
      }
      if (room.banned.has(ws.ip)) return send(ws, { t: 'error', msg: 'The host removed you from this room.' });
      if (room.members.size >= MAX_MEMBERS) return send(ws, { t: 'error', msg: 'That room is full.' });
      // Apps from before screen sharing would try to copy the file instead: ask them to update.
      if (room.movie.mode === 'screen' && !(Array.isArray(msg.caps) && msg.caps.includes('screen'))) {
        return send(ws, { t: 'error', msg: 'This room shares the screen live. Update CircleWatch to the newest version to join.' });
      }
      if (ws.room) leave(ws);
      const me = addMember(room, ws, msg.name, 0, msg.device);
      send(ws, joinedMessage(room, me));
      broadcastRoom(room);
      break;
    }
    case 'resume': {
      // Reconnecting after a dropped connection: take back the same place in the room.
      const code = normalizeCode(msg.code);
      const room = code && rooms.get(code);
      const member = room && [...room.members.values()].find((m) => m.token === String(msg.token || ''));
      if (!member) return send(ws, { t: 'resume-failed' });
      clearTimeout(member.graceTimer);
      if (ws.room && ws.room !== room) leave(ws);
      if (member.ws && member.ws !== ws) {
        member.ws.room = null;
        member.ws.close();
      }
      member.ws = ws;
      ws.member = member;
      ws.room = room;
      send(ws, joinedMessage(room, member));
      broadcastRoom(room);
      break;
    }
    case 'hd': {
      // Host made a 1080p version available (for phones) of a room that started in Original.
      const room = ws.room;
      const duration = Number(msg.duration);
      if (!room || ws.member.id !== room.hostId || room.hd || !(duration > 0 && duration < 24 * 3600)) return;
      room.hd = { duration, segmentSeconds: 4 };
      broadcastRoom(room);
      break;
    }
    case 'length': {
      // The host's player read the movie's length: guests of a live stream need it to jump around.
      const room = ws.room;
      const length = Number(msg.length);
      if (!room || ws.member.id !== room.hostId || !(length > 0 && length < 24 * 3600)) return;
      if (room.length && Math.abs(room.length - length) < 1) return;
      room.length = length;
      broadcastRoom(room);
      break;
    }
    case 'chat': {
      const room = ws.room;
      const text = String(msg.text || '').trim().slice(0, 500);
      if (!room || !text) return;
      const entry = { from: ws.member.id, name: ws.member.name, color: ws.member.color, text, at: Date.now() };
      room.chat.push(entry);
      if (room.chat.length > 50) room.chat.shift();
      broadcast(room, { t: 'chat', msg: entry });
      break;
    }
    case 'time':
      // Clock sync: the app measures its offset to this clock to play in step with everyone.
      send(ws, { t: 'time', id: msg.id, now: Date.now() });
      break;
    case 'control': {
      const room = ws.room;
      if (!room) return;
      const now = Date.now();
      const position = Math.max(0, Number(msg.position) || 0);
      const by = ws.member.id;
      const pb = room.playback;
      if (msg.action === 'start') {
        // Only the host starts the movie; everyone gets a 3-second countdown.
        if (by !== room.hostId) return;
        room.playback = { playing: true, position: 0, at: now + 3000, action: 'start', by, seq: 1 };
      } else if (!pb) {
        return; // play/pause/seek only after the movie has started
      } else if (msg.action === 'play') {
        // Small lead time so every PC starts at the same moment.
        room.playback = { playing: true, position, at: now + 400, action: 'play', by, seq: pb.seq + 1 };
      } else if (msg.action === 'pause') {
        // reason 'buffering': paused automatically because someone's stream needs to catch up.
        const reason = msg.reason === 'buffering' ? 'buffering' : undefined;
        room.playback = { playing: false, position, at: now, action: 'pause', by, seq: pb.seq + 1, reason };
      } else if (msg.action === 'seek') {
        room.playback = { playing: pb.playing, position, at: now + (pb.playing ? 400 : 0), action: 'seek', by, seq: pb.seq + 1 };
      } else if (msg.action === 'stop') {
        if (by !== room.hostId) return;
        room.playback = null;
        broadcast(room, { t: 'playback', playback: null, by });
        return;
      } else {
        return;
      }
      broadcast(room, { t: 'playback', playback: room.playback });
      break;
    }
    case 'progress': {
      if (!ws.room) return;
      ws.member.progress = Math.max(0, Math.min(100, Number(msg.pct) || 0));
      // Ready = has the whole movie, or (streaming) has enough buffered to start.
      ws.member.ready = ws.member.progress >= 100 || msg.ready === true;
      broadcastRoom(ws.room);
      break;
    }
    case 'leave':
      leave(ws);
      break;
    case 'kick': {
      // Only the host can remove someone, and not themselves.
      const room = ws.room;
      if (!room || ws.member.id !== room.hostId) return;
      const target = room.members.get(String(msg.id));
      if (!target || target.id === room.hostId) return;
      room.banned.add(target.ip);
      send(target.ws, { t: 'closed', reason: 'The host removed you from the room.' });
      removeMember(room, target);
      break;
    }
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

// A plain web page at the same address, so hosting providers (and people) can check it's up.
// ---- Web pages: the phone app is served from this same server ----
const ROOT = path.join(__dirname, '..');
const FILES = {
  '/': ['web/index.html', 'text/html; charset=utf-8'],
  '/web/app.js': ['web/app.js', 'text/javascript'],
  '/web/style.css': ['web/style.css', 'text/css'],
  '/web/icon.png': ['build/icon.png', 'image/png'],
  '/web/manifest.json': ['web/manifest.json', 'application/manifest+json'],
  '/sw.js': ['web/sw.js', 'text/javascript'],
  '/shared/sync.js': ['app/renderer/sync.js', 'text/javascript'],
  '/shared/swarm.js': ['app/renderer/swarm.js', 'text/javascript'],
  '/shared/screenshare.js': ['app/renderer/screenshare.js', 'text/javascript'],
  '/vendor/hls.min.js': ['node_modules/hls.js/dist/hls.min.js', 'text/javascript'],
};
const SECURITY_HEADERS = {
  'content-security-policy':
    "default-src 'self'; connect-src 'self' ws: wss: blob:; media-src 'self' blob:; worker-src 'self' blob:; img-src 'self' data:; style-src 'self' https://fonts.googleapis.com; font-src https://fonts.gstatic.com",
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
};

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    const relay = iceFetchedAt
      ? `on (${staticTurn() ? 'TURN_URLS' : 'Cloudflare'})`
      : process.env.CF_TURN_KEY_ID
        ? 'configured, but getting credentials failed (check the key and token)'
        : 'off';
    return res.end(`CircleWatch room server is running.\nRelay for blocked networks: ${relay}\n`);
  }
  // /join/K7F-29Q opens the phone app with the code filled in.
  const file = FILES[url.pathname] || (/^\/join\/[A-Za-z0-9-]{6,7}$/.test(url.pathname) ? FILES['/'] : null);
  if (!file) {
    res.writeHead(404, { 'content-type': 'text/plain' });
    return res.end('Not found');
  }
  fs.readFile(path.join(ROOT, file[0]), (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      return res.end('Not found');
    }
    res.writeHead(200, { 'content-type': file[1], 'cache-control': 'no-cache', ...SECURITY_HEADERS });
    res.end(data);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 64 * 1024 });
server.listen(PORT);

wss.on('connection', (ws, req) => {
  const forwarded = TRUST_PROXY && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  ws.ip = forwarded || req.socket.remoteAddress;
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
  ws.on('close', () => disconnected(ws));
});

// Drop connections that silently died (closed laptop, lost Wi-Fi).
setInterval(() => {
  for (const ip of wrongCodes.keys()) tooManyWrongCodes(ip); // forgets expired entries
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
