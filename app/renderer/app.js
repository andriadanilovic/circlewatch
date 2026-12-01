// CircleWatch renderer: Start → Host → Lobby screens and the room connection.

const $ = (id) => document.getElementById(id);
const RING = 2 * Math.PI * 44; // circumference of the progress ring (r = 44)

const state = {
  serverUrl: null,
  ws: null,
  me: null, // my member id
  token: null, // secret that lets me take my place back after a dropped connection
  reconnecting: false,
  room: null, // latest room view from the server
  movie: null, // { path, name, size } — only for the host
  transfer: null, // HostTransfer or FriendTransfer while in a room
  copy: null, // friend's copy status: { pct, bytesPerSec, done, path, error }
  lastProgressSent: 0,
  clock: new window.CWSync.ClockSync(),
  playerOpen: false,
  drifts: {}, // memberId -> { drift, at }  (how far each PC is from the room's timeline)
};

// ---------- helpers ----------

function formatBytes(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return `${n.toFixed(n >= 10 || i === 0 ? 0 : 1)} ${units[i]}`;
}

// "Arrival.2016.2160p.HDR.mkv" → "Arrival 2016 2160p HDR"
function prettyTitle(fileName) {
  return fileName.replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ').trim();
}

let toastTimer;
function toast(text, ms = 2500) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), ms);
}

function myName() {
  return $('my-name').value.trim() || 'Guest';
}

function show(screen) {
  for (const id of ['start', 'host', 'lobby']) $(`screen-${id}`).hidden = id !== screen;
  $('back').hidden = screen === 'start';
  $('start-error').textContent = '';
  $('host-error').textContent = '';
}

// ---------- server connection ----------

function connect() {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) return Promise.resolve(state.ws);
  if (state.connecting) return state.connecting; // one connection attempt at a time
  state.connecting = new Promise((resolve, reject) => {
    const ws = new WebSocket(state.serverUrl);
    // The free server sleeps when unused and takes up to a minute to wake.
    const slow = setTimeout(() => toast('Waking up the server. The first time can take up to a minute…', 8000), 3000);
    const done = () => {
      clearTimeout(slow);
      state.connecting = null;
    };
    ws.onopen = () => {
      done();
      state.ws = ws;
      startClockSync();
      resolve(ws);
    };
    ws.onerror = () => {
      done();
      reject(new Error("Can't reach the CircleWatch server. Check your internet and try again."));
    };
    ws.onmessage = (e) => {
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      onMessage(msg);
    };
    ws.onclose = () => {
      if (state.ws !== ws && state.ws) return; // an older connection closing
      state.ws = null;
      if (state.room) reconnect();
    };
  });
  return state.connecting;
}

function send(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function onMessage(msg) {
  switch (msg.t) {
    case 'joined':
      state.token = msg.token;
      state.iceServers = msg.iceServers;
      state.relay = !!msg.relay;
      state.chat = Array.isArray(msg.chat) ? msg.chat : [];
      if (state.reconnecting) {
        // Back after a dropped connection: keep the copy and the movie going as they are.
        state.reconnecting = false;
        state.me = msg.you;
        state.room = msg.room;
        syncMembers();
        renderLobby();
        toast('Reconnected.');
        break;
      }
      state.me = msg.you;
      state.room = msg.room;
      state.drifts = {};
      renderLobby();
      show('lobby');
      maybeOpenPlayer();
      startTransfer().catch((err) => {
        state.copy = { ...(state.copy || {}), error: err.message || 'Could not start copying the movie.' };
        renderLobby();
      });
      break;
    case 'room':
      state.room = msg.room;
      syncMembers();
      maybePreparePhoneVersion();
      renderLobby();
      break;
    case 'time':
      onTimeReply(msg);
      break;
    case 'chat':
      if (msg.msg) {
        state.chat = [...(state.chat || []), msg.msg].slice(-50);
        if (state.playerOpen && state.room && state.room.playback) updateOverlay(state.room.playback, serverNow());
      }
      break;
    case 'playback':
      onPlayback(msg);
      break;
    case 'sync':
      state.drifts[msg.from] = { drift: Number(msg.drift) || 0, at: Date.now() };
      break;
    case 'signal':
      {
        // Each sharing group has its own connections: 'o' = original pieces, 'h' = 1080p chunks.
        const swarm = msg.s === 'h' && state.phoneSwarm ? state.phoneSwarm : state.transfer;
        if (swarm && msg.data && (msg.s || 'o') === swarm.groupId) swarm.onSignal(msg.from, msg.data).catch(() => {});
      }
      break;
    case 'resume-failed':
      state.reconnecting = false;
      leaveRoom(false);
      toast("Couldn't get back into the room. It may have closed.");
      break;
    case 'closed':
      leaveRoom(false);
      toast(msg.reason || 'The room was closed.');
      break;
    case 'error':
      // Show it on whichever screen the person is looking at.
      $($('screen-host').hidden ? 'start-error' : 'host-error').textContent = msg.msg;
      break;
  }
}

// The connection dropped: keep trying for ~40 s to take our place back in the room.
async function reconnect() {
  if (state.reconnecting) return;
  state.reconnecting = true;
  renderLobby();
  const code = state.room && state.room.code;
  for (let attempt = 0; attempt < 20 && state.reconnecting && state.room; attempt++) {
    await new Promise((r) => setTimeout(r, attempt === 0 ? 500 : 2000));
    try {
      await connect();
      send({ t: 'resume', code, token: state.token });
      return; // the 'joined' (or 'resume-failed') reply finishes the job
    } catch {
      // server not reachable yet; try again
    }
  }
  if (state.reconnecting) {
    state.reconnecting = false;
    leaveRoom(false);
    toast('Lost connection to the room.');
  }
}

function leaveRoom(notifyServer = true) {
  state.reconnecting = false;
  if (notifyServer) send({ t: 'leave' });
  closePlayer();
  stopTransfer();
  state.room = null;
  state.me = null;
  show('start');
}

// ---------- movie sharing (BitTorrent-style) ----------

const signalFor = (groupId) => (to, data) => send({ t: 'signal', to, data, s: groupId });

/** Who shares with whom: phones only connect to members who can send them something. */
function groupMembers(groupId) {
  const room = state.room;
  if (!room) return [];
  return room.members
    .filter((m) => {
      if (m.id === room.hostId) return true;
      if (groupId === 'o') return m.device !== 'phone'; // phones can't play the original: they use 'h'
      return true; // 'h': PCs in a 1080p room and phones (phones only download)
    })
    .map((m) => m.id);
}

function syncMembers() {
  if (state.transfer) state.transfer.updateMembers(groupMembers(state.transfer.groupId));
  if (state.phoneSwarm) state.phoneSwarm.updateMembers(groupMembers('h'));
}

function sendProgress(force) {
  const copy = state.copy;
  if (!copy) return;
  const now = Date.now();
  if (!force && now - state.lastProgressSent < 1000) return;
  state.lastProgressSent = now;
  const streaming = state.room && state.room.movie.mode === 'stream';
  send({ t: 'progress', pct: copy.done ? 100 : copy.pct, ready: copy.done || (streaming && copy.streamReady) });
}

async function startTransfer() {
  stopTransfer();
  const room = state.room;
  const isHost = state.me === room.hostId;
  if (isHost) await window.circlewatch.hostOpen(state.movie.path);
  state.copy = isHost ? null : { pct: 0, bytesPerSec: 0, done: false };
  state.lastProgressSent = 0;
  const hd = is1080p();
  const swarm = new window.CWSwarm.Swarm({
    iceServers: state.iceServers,
    onLinkChange: () => renderLobbyThrottled(),
    me: state.me,
    hostId: room.hostId,
    movie: room.movie,
    pieceSize: state.pieceSize,
    mode: room.movie.mode,
    segments: hd ? { count: Math.ceil(room.movie.duration / room.movie.segmentSeconds), segmentSeconds: room.movie.segmentSeconds } : undefined,
    signal: signalFor(hd ? 'h' : 'o'),
    store: hd ? window.circlewatch.segStore : window.circlewatch.store,
    host: hd ? window.circlewatch.segHost : window.circlewatch.host,
    onFinal: (n) => window.circlewatch.hlsFinal(n),
    onProgress: (p) => {
      if (isHost) {
        state.upload = p.upBytesPerSec;
        return;
      }
      const wasReady = state.copy && state.copy.streamReady;
      state.copy = { ...state.copy, ...p, error: null };
      sendProgress(p.streamReady && !wasReady);
      renderLobbyThrottled();
      if (p.streamReady && !wasReady) maybeOpenPlayer(); // movie already running: join in
    },
    onDone: (path) => {
      state.copy = { ...state.copy, pct: 100, done: true, path, error: null };
      sendProgress(true);
      renderLobby();
      maybeOpenPlayer(); // joined while the movie was already playing
    },
    onError: (message) => {
      state.copy = { ...state.copy, error: message };
      renderLobby();
    },
  });
  swarm.groupId = hd ? 'h' : 'o';
  state.transfer = swarm;
  await swarm.start();
  if (isHost && hd) {
    // Chunks converted before the room existed.
    for (const seg of state.pendingSegments || []) swarm.addSegment(seg);
    state.pendingSegments = [];
    if (state.converting && state.converting.done) swarm.setFinal(state.converting.count);
  }
  syncMembers();
  maybePreparePhoneVersion();
}

// Host of an Original room: when a phone joins, make a 1080p version for the phones.
async function maybePreparePhoneVersion() {
  const room = state.room;
  if (!room || state.me !== room.hostId || is1080p() || state.phoneSwarm || state.preparingPhones) return;
  if (!room.members.some((m) => m.device === 'phone') || !state.transfer) return;
  state.preparingPhones = true;
  try {
    const info = await window.circlewatch.transcodeStart(state.movie.path);
    state.converting = { encoder: info.encoder, speed: 0, converted: 0, duration: info.duration, done: false };
    const swarm = new window.CWSwarm.Swarm({
    iceServers: state.iceServers,
    onLinkChange: () => renderLobbyThrottled(),
      me: state.me,
      hostId: room.hostId,
      movie: room.movie,
      pieceSize: state.pieceSize,
      mode: 'stream',
      segments: { count: Math.ceil(info.duration / 4), segmentSeconds: 4 },
      signal: signalFor('h'),
      host: window.circlewatch.segHost,
    });
    swarm.groupId = 'h';
    state.phoneSwarm = swarm;
    await swarm.start();
    for (const seg of state.pendingSegments) swarm.addSegment(seg);
    state.pendingSegments = [];
    send({ t: 'hd', duration: info.duration });
    syncMembers();
    toast('A phone joined: making a 1080p version for phones.', 4000);
  } catch (err) {
    toast(`Couldn't make a version for phones: ${err.message || err}`, 8000);
  } finally {
    state.preparingPhones = false;
  }
}

function stopTransfer() {
  if (state.phoneSwarm) state.phoneSwarm.close();
  state.phoneSwarm = null;
  if (!state.transfer) return;
  const wasHost = state.transfer.isHost;
  state.transfer.close();
  state.transfer = null;
  state.copy = null;
  state.streamUrl = null;
  if (wasHost) window.circlewatch.hostClose();
  if (wasHost && state.converting) window.circlewatch.transcodeStop();
  state.converting = null;
}

function is1080p() {
  return !!state.room && state.room.movie.quality === '1080p';
}

// Host, 1080p: hand each converted chunk to the sharing engine as it's made.
state.pendingSegments = [];
window.circlewatch.onTranscode((ev, data) => {
  const swarm =
    state.phoneSwarm || (state.transfer && state.transfer.isHost && state.transfer.segmented ? state.transfer : null);
  if (ev === 'segment') {
    if (swarm) swarm.addSegment(data);
    else state.pendingSegments.push(data);
  } else if (ev === 'done') {
    if (state.converting) Object.assign(state.converting, { done: true, count: data });
    if (swarm) swarm.setFinal(data);
  } else if (ev === 'progress') {
    if (state.converting) Object.assign(state.converting, { speed: data.speed, converted: data.converted });
    renderLobbyThrottled();
  } else if (ev === 'error') {
    toast(data, 8000);
  }
});

// Streaming: the player is reading at this piece, so fetch from there first.
window.circlewatch.onStreamNeed((piece) => state.transfer && state.transfer.need(piece));

// Friend: what's happening with the connection to the host.
function connectingText(room) {
  const host = room.members.find((m) => m.id === room.hostId);
  const name = host ? `${host.name}'s ${host.device === 'phone' ? 'phone' : 'PC'}` : 'the host';
  const link = state.transfer ? state.transfer.linkTo(room.hostId) : { state: 'waiting', seconds: 0 };
  if (link.state === 'failed' || (link.state !== 'connected' && link.seconds > 20)) {
    if (host && host.away) return `Can't reach ${name}. The host must keep CircleWatch open.`;
    return state.relay
      ? `Can't connect to ${name}. Check both internet connections, then rejoin.`
      : `Can't connect to ${name}: your networks block a direct connection. Try being on the same Wi-Fi.`;
  }
  return `Connecting to ${name}…`;
}

function formatDuration(seconds) {
  if (!isFinite(seconds) || seconds <= 0) return '';
  if (seconds < 60) return 'less than a minute left';
  const min = Math.round(seconds / 60);
  if (min < 60) return `about ${min} min left`;
  return `about ${Math.floor(min / 60)} h ${min % 60} min left`;
}

let renderQueued = false;
function renderLobbyThrottled() {
  if (renderQueued) return;
  renderQueued = true;
  setTimeout(() => {
    renderQueued = false;
    renderLobby();
  }, 250);
}

// ---------- Start ----------

$('go-host').addEventListener('click', () => show('host'));

$('join-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = $('join-code').value.trim();
  if (!code) {
    $('start-error').textContent = 'Type the room code your friend sent you.';
    return;
  }
  try {
    await connect();
    send({ t: 'join', code, name: myName(), device: 'pc' });
  } catch (err) {
    $('start-error').textContent = err.message;
  }
});

// Format the code as the user types: "k7f29q" → "K7F-29Q"
$('join-code').addEventListener('input', (e) => {
  const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  e.target.value = raw.length > 3 ? `${raw.slice(0, 3)}-${raw.slice(3)}` : raw;
});

$('back').addEventListener('click', () => {
  if (state.room) leaveRoom();
  else show('start');
});

// ---------- Host ----------

function setMovie(file) {
  if (!file) return;
  if (file.error) {
    $('host-error').textContent = file.error;
    return;
  }
  $('host-error').textContent = '';
  state.movie = file;
  $('file-name').textContent = file.name;
  $('file-meta').textContent = `${formatBytes(file.size)} · click to choose another file`;
  $('open-room').disabled = false;
}

$('dropzone').addEventListener('click', async () => setMovie(await window.circlewatch.pickMovie()));

const dz = $('dropzone');
dz.addEventListener('dragover', (e) => {
  e.preventDefault();
  dz.classList.add('dragging');
});
dz.addEventListener('dragleave', () => dz.classList.remove('dragging'));
dz.addEventListener('drop', async (e) => {
  e.preventDefault();
  dz.classList.remove('dragging');
  const file = e.dataTransfer.files[0];
  if (!file) return;
  const info = await window.circlewatch.describeDroppedFile(file);
  if (info) setMovie(info);
  else $('host-error').textContent = "That doesn't look like a file we can use.";
});
// Dropping a file anywhere else in the window shouldn't navigate away.
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => e.preventDefault());

$('open-room').addEventListener('click', async () => {
  if (!state.movie) return;
  try {
    await connect();
    const choice = document.querySelector('input[name="mode"]:checked').value; // e.g. "stream-1080p"
    const [mode, quality] = choice.split('-');
    const movie = { name: state.movie.name, size: state.movie.size, mode, quality: quality || 'original' };
    state.converting = null;
    if (quality === '1080p') {
      // Start converting now; friends can begin watching after the first few seconds.
      $('open-room').disabled = true;
      $('host-error').textContent = '';
      toast('Getting your PC ready to convert…', 8000);
      try {
        const info = await window.circlewatch.transcodeStart(state.movie.path);
        movie.duration = info.duration;
        state.converting = { encoder: info.encoder, speed: 0, converted: 0, duration: info.duration, done: false };
      } finally {
        $('open-room').disabled = false;
      }
    }
    send({ t: 'create', name: myName(), movie, device: 'pc' });
  } catch (err) {
    $('host-error').textContent = err.message;
  }
});

// ---------- Lobby ----------

function memberEl(member) {
  // Show my own copy progress live instead of waiting for the server's echo.
  const m =
    member.id === state.me && state.copy
      ? { ...member, progress: state.copy.pct, ready: state.copy.done || (isStreaming() && state.copy.streamReady) }
      : member;
  const li = document.createElement('li');
  li.className = 'member';
  const ready = m.progress >= 100;
  const canStart = m.ready || ready;
  const dash = `${(RING * m.progress) / 100} ${RING}`;
  li.innerHTML = `
    <div class="ring">
      <svg viewBox="0 0 96 96" aria-hidden="true">
        <circle class="track" cx="48" cy="48" r="44"></circle>
        ${m.progress > 0 ? `<circle class="${ready ? 'done' : 'bar'}" cx="48" cy="48" r="44" stroke-dasharray="${ready ? '' : dash}"></circle>` : ''}
      </svg>
      <div class="avatar"></div>
    </div>
    <div class="member-name"></div>
    <div class="member-status ${canStart ? 'ready' : ''}"></div>`;
  const avatar = li.querySelector('.avatar');
  avatar.style.background = m.color;
  avatar.textContent = (m.name[0] || '?').toUpperCase();
  li.querySelector('.member-name').textContent = m.id === state.me ? `${m.name} (you)` : m.name;
  // Streaming: "Ready · 34%" means enough is buffered to start; the rest keeps loading.
  const status = ready ? 'Ready' : canStart ? `Ready · ${Math.floor(m.progress)}%` : `${Math.floor(m.progress)}%`;
  li.querySelector('.member-status').textContent = m.id === state.room.hostId ? `${status} · host` : status;

  // The host can remove anyone else from the room.
  if (state.me === state.room.hostId && m.id !== state.me) {
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'remove-btn';
    remove.setAttribute('aria-label', `Remove ${m.name} from the room`);
    remove.title = `Remove ${m.name}`;
    remove.innerHTML = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 6l12 12M18 6L6 18"/></svg>';
    remove.addEventListener('click', () => {
      if (confirm(`Remove ${m.name} from the room? They won't be able to rejoin it.`)) send({ t: 'kick', id: m.id });
    });
    li.querySelector('.ring').append(remove);
  }
  return li;
}

function renderLobby() {
  const room = state.room;
  if (!room) return;
  $('lobby-title').textContent = prettyTitle(room.movie.name);
  const how = room.movie.mode === 'stream' ? `Streaming · ${room.movie.quality === '1080p' ? '1080p' : 'Original quality'}` : 'Download first';
  $('lobby-meta').textContent = `${formatBytes(room.movie.size)} · ${how}`;
  $('room-code').textContent = room.code;

  const list = $('members');
  list.replaceChildren(...room.members.map(memberEl));

  const waiting = room.members.filter((m) => !(m.ready || m.progress >= 100)).length;
  const isHost = state.me === room.hostId;
  const alone = room.members.length < 2;
  const started = !!room.playback;
  $('play-label').textContent = started ? 'Back to the movie' : 'Play when ready';
  $('play').disabled = started ? !haveMovie() : !isHost || waiting > 0 || alone;
  const copy = state.copy;
  let status;
  if (copy && copy.error) {
    status = copy.error;
  } else if (copy && !copy.done && !(isStreaming() && copy.streamReady)) {
    const left = ((100 - copy.pct) / 100) * room.movie.size;
    const eta = copy.bytesPerSec ? formatDuration(left / copy.bytesPerSec) : '';
    const from = copy.peers > 1 ? ` from ${copy.peers} people` : '';
    status = copy.bytesPerSec
      ? `${isStreaming() ? 'Buffering' : 'Copying the movie'}: ${formatBytes(copy.bytesPerSec)}/s${from}${eta && !isStreaming() ? `, ${eta}` : ''}.`
      : connectingText(room);
  } else if (alone) {
    status = 'Send your friends the invite code below.';
  } else if (waiting > 0) {
    status = `Waiting for ${waiting} ${waiting === 1 ? 'friend' : 'friends'} to ${isStreaming() ? 'buffer' : 'finish copying'} the movie.`;
  } else {
    status = isHost ? 'Everyone is ready.' : 'Everyone is ready. Waiting for the host to press play.';
  }
  const conv = state.converting;
  if (isHost && conv && !conv.done && conv.duration) {
    const pct = Math.min(100, Math.round((conv.converted / conv.duration) * 100));
    status += ` Converting to 1080p with your ${conv.encoder}: ${pct}%${conv.speed ? `, ${conv.speed.toFixed(1)}× real time` : ''}.`;
    if (conv.speed && conv.speed < 1.1) status += ' That may be too slow to keep up.';
  }
  if (state.reconnecting) status = 'Connection lost. Reconnecting…';
  $('lobby-status').textContent = status;
  $('lobby-status').classList.toggle('error-text', !!(copy && copy.error));
  $('show-file').hidden = !(copy && copy.done);
}

$('show-file').addEventListener('click', () => {
  if (state.copy && state.copy.path) window.circlewatch.showInFolder(state.copy.path);
});

$('copy-code').addEventListener('click', async () => {
  if (!state.room) return;
  // Phones join in the browser: the room server's web address + /join/CODE.
  const web = state.serverUrl.replace(/^ws(s?):/, 'http$1:').replace(/\/$/, '');
  await navigator.clipboard.writeText(`Join my CircleWatch movie night! Room code: ${state.room.code}\nOn a phone, open: ${web}/join/${state.room.code}`);
  toast('Invite copied: room code and phone link. Send it to your friends.', 3500);
});

$('play').addEventListener('click', () => {
  if (state.room && state.room.playback) maybeOpenPlayer(); // rejoin a movie in progress
  else send({ t: 'control', action: 'start' });
});

// ---------- startup ----------

(async () => {
  const cfg = await window.circlewatch.config();
  state.serverUrl = cfg.serverUrl;
  state.pieceSize = cfg.pieceSize;
  try {
    $('my-name').value = localStorage.getItem('name') || '';
  } catch {}
  $('my-name').addEventListener('change', () => {
    try {
      localStorage.setItem('name', $('my-name').value.trim());
    } catch {}
  });
  show('start');
  // Wake the server early: a free server that was asleep takes about a minute to start.
  connect().catch(() => {});
})();

// ---------- synced playback ----------

const { correction, expectedPosition, isRunning, formatTime } = window.CWSync;
const TICK_MS = 250;
let tickTimer = null;
let clockTimer = null;
let seekCooldownUntil = 0;
let lastDriftSent = 0;
let opening = false;

// Clock sync: a burst of pings when connecting, then one every 10 seconds.
function startClockSync() {
  clearInterval(clockTimer);
  state.clock = new window.CWSync.ClockSync();
  let burst = 0;
  const ping = () => send({ t: 'time', id: performance.now() });
  const burstTimer = setInterval(() => {
    ping();
    if (++burst >= 6) clearInterval(burstTimer);
  }, 150);
  clockTimer = setInterval(ping, 10000);
}

function onTimeReply(msg) {
  // `id` is the local send time (performance.now keeps ticking smoothly even if the PC clock changes).
  const sentAt = Number(msg.id);
  if (!isFinite(sentAt)) return;
  const receivedAt = performance.now();
  // Convert to wall-clock based offset: serverNow() = Date.now() + offset.
  const wallShift = Date.now() - receivedAt;
  state.clock.addSample(sentAt + wallShift, msg.now, receivedAt + wallShift);
}

const serverNow = () => state.clock.serverNow();

function memberById(id) {
  return state.room && state.room.members.find((m) => m.id === id);
}

function isStreaming() {
  return !!state.room && state.room.movie.mode === 'stream';
}

function haveMovie() {
  if (!state.room) return false;
  if (state.me === state.room.hostId) return !!state.movie;
  return !!state.copy && (state.copy.done || (isStreaming() && state.copy.streamReady));
}

/** What the player should open: the file on disk, or (streaming) the local stream address. */
async function moviePath() {
  if (!haveMovie()) return null;
  if (state.me === state.room.hostId) return state.movie.path;
  if (state.copy.done && !isStreaming()) return state.copy.path;
  if (!state.streamUrl) {
    const movie = state.room.movie;
    state.streamUrl = is1080p()
      ? await window.circlewatch.hlsUrl({ duration: movie.duration, segmentSeconds: movie.segmentSeconds })
      : await window.circlewatch.streamUrl(movie.name);
  }
  return state.streamUrl;
}

async function maybeOpenPlayer() {
  if (state.playerOpen || opening || !state.room || !state.room.playback || !haveMovie()) return;
  opening = true;
  try {
    await window.cwPlayer.open(await moviePath());
    state.playerOpen = true;
    seekCooldownUntil = 0;
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, TICK_MS);
    tick();
  } catch (err) {
    toast(`Couldn't open the player: ${err.message || err}`);
  } finally {
    opening = false;
  }
}

function closePlayer() {
  clearInterval(tickTimer);
  tickTimer = null;
  if (state.playerOpen) {
    state.playerOpen = false;
    window.cwPlayer.close();
  }
}

// The player window closed by itself (e.g. the video failed to play).
window.cwPlayer.onClosed(() => {
  if (!state.playerOpen) return;
  state.playerOpen = false;
  clearInterval(tickTimer);
  renderLobby();
});

function actionText(pb) {
  const pos = formatTime(pb.position);
  if (pb.action === 'pause' && pb.reason === 'buffering') return 'is catching up. Waiting a moment…';
  if (pb.action === 'pause') return `paused at ${pos}`;
  if (pb.action === 'play') return `pressed play`;
  if (pb.action === 'seek') return `jumped to ${pos}`;
  return null;
}

function onPlayback(msg) {
  if (!state.room) return;
  const previous = state.room.playback;
  state.room.playback = msg.playback;
  if (!msg.playback) {
    // The host ended the movie: back to the lobby.
    closePlayer();
    renderLobby();
    if (previous) toast('The host ended the movie.');
    return;
  }
  seekCooldownUntil = 0; // apply the new state right away
  const pb = msg.playback;
  const who = memberById(pb.by);
  const text = actionText(pb);
  if (who && pb.by !== state.me && text) window.cwPlayer.toast({ text: `${who.name} ${text}`, member: who });
  renderLobby();
  if (!state.playerOpen) maybeOpenPlayer();
  else tick();
}

async function tick() {
  if (!state.playerOpen || !state.room || !state.room.playback) return;
  const pb = state.room.playback;
  const local = await window.cwPlayer.read();
  if (!local) return;
  const now = serverNow();
  let cmd = correction(pb, now, { position: local.position, paused: local.paused });

  // Past the end of the movie: just stay paused at the end.
  if (local.duration && expectedPosition(pb, now) >= local.duration - 0.3) {
    cmd = { pause: true, speed: 1, seekTo: null, drift: 0 };
  }
  // Streaming and out of movie: don't chase ahead into parts that haven't arrived (that
  // only throws the buffer away); pause the room instead (see handleBuffering).
  // (A new room action, like someone jumping, is always followed.)
  const newAction = pb.seq !== lastSeq;
  lastSeq = pb.seq;
  const starving = isStreaming() && !(state.copy && state.copy.done) && (local.buffering || (cmd.drift > 0.4 && local.cached < 1.5));
  if (starving && pb.playing && !newAction) cmd = { ...cmd, seekTo: null, speed: 1 };
  // After a jump, give the player a moment to settle before judging it again.
  if (Date.now() < seekCooldownUntil) cmd = { ...cmd, seekTo: null, speed: 1 };
  else if (cmd.seekTo != null) seekCooldownUntil = Date.now() + 1500;

  await window.cwPlayer.apply(cmd);
  handleBuffering(pb, local, now, starving);

  if (Date.now() - lastDriftSent > 2000) {
    lastDriftSent = Date.now();
    send({ t: 'sync', drift: cmd.drift });
  }
  state.drifts[state.me] = { drift: cmd.drift, at: Date.now() };
  updateOverlay(pb, now);
}

// Streaming: if my player runs out of movie, pause the room for everyone, and press play
// again once enough has arrived (only if it was my buffering that paused it).
let starvingTicks = 0;
let lastSeq = null;
function handleBuffering(pb, local, now, starving) {
  if (!isStreaming() || state.me === state.room.hostId) return;
  if (pb.playing && isRunning(pb, now)) {
    // Count up while starving, count down slowly otherwise, so brief hiccups don't reset it.
    starvingTicks = starving ? starvingTicks + 1 : Math.max(0, starvingTicks - 1);
    if (starvingTicks >= 4) {
      starvingTicks = 0;
      // Pause where I am, so nobody has to jump back.
      send({ t: 'control', action: 'pause', position: expectedPosition(pb, now), reason: 'buffering' });
    }
    return;
  }
  starvingTicks = 0;
  const done = state.copy && state.copy.done;
  // Seconds of movie ready ahead: what the player has buffered, or what has arrived in a row
  // from where it's reading (movie size / length gives the bytes per second).
  const aheadSecs = state.transfer ? state.transfer.aheadSeconds(local.position, local.duration || state.room.movie.duration) : 0;
  if (!pb.playing && pb.reason === 'buffering' && pb.by === state.me && (Math.max(local.cached, aheadSecs) >= 10 || done)) {
    send({ t: 'control', action: 'play', position: pb.position });
  }
}

function updateOverlay(pb, now) {
  const members = state.room.members;
  const fresh = (d) => d && Date.now() - d.at < 5000 && Math.abs(d.drift) < 0.3;
  const countdown = pb.playing && now < pb.at && pb.action === 'start' ? Math.ceil((pb.at - now) / 1000) : null;
  window.cwPlayer.updateOverlay({
    title: prettyTitle(state.room.movie.name),
    members: members.map((m) => {
      const d = state.drifts[m.id];
      const sync = m.away ? 'reconnecting' : !d || Date.now() - d.at > 5000 ? '' : Math.abs(d.drift) < 0.3 ? 'synced' : 'catching up';
      return { id: m.id, name: m.name, color: m.color, device: m.device, sync };
    }),
    me: state.me,
    chat: state.chat || [],
    running: pb.playing,
    countdown,
    inSync: members.filter((m) => fresh(state.drifts[m.id])).length,
    total: members.length,
    connected: !!state.ws,
  });
}

// Controls pressed in the player: shared with the whole room.
window.cwPlayer.onAction((action) => {
  const pb = state.room && state.room.playback;
  if (!pb || !action) return;
  const now = serverNow();
  const here = expectedPosition(pb, now);
  if (action.type === 'toggle') {
    send(pb.playing ? { t: 'control', action: 'pause', position: here } : { t: 'control', action: 'play', position: pb.position });
  } else if (action.type === 'seek') {
    send({ t: 'control', action: 'seek', position: Math.max(0, Number(action.position) || 0) });
  } else if (action.type === 'skip') {
    send({ t: 'control', action: 'seek', position: Math.max(0, here + (Number(action.by) || 0)) });
  } else if (action.type === 'chat') {
    const text = String(action.text || '').trim();
    if (text) send({ t: 'chat', text });
  } else if (action.type === 'player-window') {
    switchPlayerMode('window');
  } else if (action.type === 'leave') {
    leaveRoom();
  }
});

// Lobby: refresh the connection status every couple of seconds while waiting.
setInterval(() => state.room && !state.playerOpen && renderLobby(), 2000);

// "No picture?": show the movie in mpv's own window instead (remembered for next time).
async function switchPlayerMode(mode) {
  await window.cwPlayer.setMode(mode);
  $('separate-player').checked = mode === 'window';
  if (state.playerOpen) {
    closePlayer();
    await maybeOpenPlayer();
  }
  if (mode === 'window') toast('The movie now opens in its own player window. Pause and jumps there still apply to everyone.', 6000);
}
$('separate-player').addEventListener('change', (e) => switchPlayerMode(e.target.checked ? 'window' : 'embedded'));
window.cwPlayer.getMode().then((mode) => ($('separate-player').checked = mode === 'window'));

$('show-log').addEventListener('click', () => window.cwPlayer.showLog());
