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
      if (state.reconnecting) {
        // Back after a dropped connection: keep the copy and the movie going as they are.
        state.reconnecting = false;
        state.me = msg.you;
        state.room = msg.room;
        if (state.transfer && state.transfer.keepOnly) state.transfer.keepOnly(msg.room.members.map((m) => m.id));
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
      if (state.transfer && state.transfer.keepOnly) state.transfer.keepOnly(msg.room.members.map((m) => m.id));
      renderLobby();
      break;
    case 'time':
      onTimeReply(msg);
      break;
    case 'playback':
      onPlayback(msg);
      break;
    case 'sync':
      state.drifts[msg.from] = { drift: Number(msg.drift) || 0, at: Date.now() };
      break;
    case 'signal':
      if (state.transfer && msg.data) state.transfer.onSignal(msg.from, msg.data).catch(() => {});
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

// ---------- movie copy ----------

const signal = (to, data) => send({ t: 'signal', to, data });

async function startTransfer() {
  stopTransfer();
  const room = state.room;
  if (state.me === room.hostId) {
    await window.circlewatch.hostOpen(state.movie.path);
    state.transfer = new window.CWTransfer.HostTransfer({
      size: room.movie.size,
      read: (offset, length) => window.circlewatch.hostRead(offset, length),
      signal,
    });
    return;
  }

  state.copy = { pct: 0, bytesPerSec: 0, done: false };
  state.lastProgressSent = 0;
  const transfer = new window.CWTransfer.FriendTransfer({
    hostId: room.hostId,
    movie: room.movie,
    io: window.circlewatch.recv,
    signal,
    onProgress: ({ pct, bytesPerSec }) => {
      state.copy = { ...state.copy, pct, bytesPerSec };
      const now = Date.now();
      if (now - state.lastProgressSent > 1000) {
        state.lastProgressSent = now;
        send({ t: 'progress', pct });
      }
      renderLobbyThrottled();
    },
    onDone: (path) => {
      state.copy = { ...state.copy, pct: 100, done: true, path, error: null };
      send({ t: 'progress', pct: 100 });
      renderLobby();
      maybeOpenPlayer(); // joined while the movie was already playing
    },
    onError: (message) => {
      state.copy = { ...state.copy, error: message };
      renderLobby();
    },
  });
  state.transfer = transfer;
  await transfer.start();
}

function stopTransfer() {
  if (!state.transfer) return;
  const wasHost = state.transfer instanceof window.CWTransfer.HostTransfer;
  state.transfer.close();
  state.transfer = null;
  state.copy = null;
  if (wasHost) window.circlewatch.hostClose();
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
    send({ t: 'join', code, name: myName() });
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
    send({ t: 'create', name: myName(), movie: { name: state.movie.name, size: state.movie.size } });
  } catch (err) {
    $('host-error').textContent = err.message;
  }
});

// ---------- Lobby ----------

function memberEl(member) {
  // Show my own copy progress live instead of waiting for the server's echo.
  const m = member.id === state.me && state.copy ? { ...member, progress: state.copy.pct } : member;
  const li = document.createElement('li');
  li.className = 'member';
  const ready = m.progress >= 100;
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
    <div class="member-status ${ready ? 'ready' : ''}"></div>`;
  const avatar = li.querySelector('.avatar');
  avatar.style.background = m.color;
  avatar.textContent = (m.name[0] || '?').toUpperCase();
  li.querySelector('.member-name').textContent = m.id === state.me ? `${m.name} (you)` : m.name;
  const status = ready ? 'Ready' : `${Math.floor(m.progress)}%`;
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
  $('lobby-meta').textContent = formatBytes(room.movie.size);
  $('room-code').textContent = room.code;

  const list = $('members');
  list.replaceChildren(...room.members.map(memberEl));

  const waiting = room.members.filter((m) => m.progress < 100).length;
  const isHost = state.me === room.hostId;
  const alone = room.members.length < 2;
  const started = !!room.playback;
  $('play-label').textContent = started ? 'Back to the movie' : 'Play when ready';
  $('play').disabled = started ? !haveMovie() : !isHost || waiting > 0 || alone;
  const copy = state.copy;
  let status;
  if (copy && copy.error) {
    status = copy.error;
  } else if (copy && !copy.done) {
    const left = ((100 - copy.pct) / 100) * room.movie.size;
    const eta = copy.bytesPerSec ? formatDuration(left / copy.bytesPerSec) : '';
    status = copy.bytesPerSec
      ? `Copying the movie: ${formatBytes(copy.bytesPerSec)}/s${eta ? `, ${eta}` : ''}.`
      : 'Connecting to the host…';
  } else if (alone) {
    status = 'Send your friends the invite code below.';
  } else if (waiting > 0) {
    status = `Waiting for ${waiting} ${waiting === 1 ? 'friend' : 'friends'} to finish copying the movie.`;
  } else {
    status = isHost ? 'Everyone is ready.' : 'Everyone is ready. Waiting for the host to press play.';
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
  await navigator.clipboard.writeText(state.room.code);
  toast('Code copied. Send it to your friends.');
});

$('play').addEventListener('click', () => {
  if (state.room && state.room.playback) maybeOpenPlayer(); // rejoin a movie in progress
  else send({ t: 'control', action: 'start' });
});

// ---------- startup ----------

(async () => {
  const cfg = await window.circlewatch.config();
  state.serverUrl = cfg.serverUrl;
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

function moviePath() {
  if (!state.room) return null;
  if (state.me === state.room.hostId) return state.movie && state.movie.path;
  return state.copy && state.copy.done ? state.copy.path : null;
}

function haveMovie() {
  return !!moviePath();
}

async function maybeOpenPlayer() {
  if (state.playerOpen || opening || !state.room || !state.room.playback || !haveMovie()) return;
  opening = true;
  try {
    await window.cwPlayer.open(moviePath());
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
  // After a jump, give the player a moment to settle before judging it again.
  if (Date.now() < seekCooldownUntil) cmd = { ...cmd, seekTo: null, speed: 1 };
  else if (cmd.seekTo != null) seekCooldownUntil = Date.now() + 1500;

  await window.cwPlayer.apply(cmd);

  if (Date.now() - lastDriftSent > 2000) {
    lastDriftSent = Date.now();
    send({ t: 'sync', drift: cmd.drift });
  }
  state.drifts[state.me] = { drift: cmd.drift, at: Date.now() };
  updateOverlay(pb, now);
}

function updateOverlay(pb, now) {
  const members = state.room.members;
  const fresh = (d) => d && Date.now() - d.at < 5000 && Math.abs(d.drift) < 0.3;
  const countdown = pb.playing && now < pb.at && pb.action === 'start' ? Math.ceil((pb.at - now) / 1000) : null;
  window.cwPlayer.updateOverlay({
    title: prettyTitle(state.room.movie.name),
    members: members.map(({ id, name, color }) => ({ id, name, color })),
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
  } else if (action.type === 'leave') {
    leaveRoom();
  }
});
