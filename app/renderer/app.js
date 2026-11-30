// CircleWatch renderer: Start → Host → Lobby screens and the room connection.

const $ = (id) => document.getElementById(id);
const RING = 2 * Math.PI * 44; // circumference of the progress ring (r = 44)

const state = {
  serverUrl: null,
  ws: null,
  me: null, // my member id
  room: null, // latest room view from the server
  movie: null, // { path, name, size } — only for the host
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
function toast(text) {
  const el = $('toast');
  el.textContent = text;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 2500);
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
  return new Promise((resolve, reject) => {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) return resolve(state.ws);
    const ws = new WebSocket(state.serverUrl);
    ws.onopen = () => {
      state.ws = ws;
      resolve(ws);
    };
    ws.onerror = () => reject(new Error("Can't reach the CircleWatch server. Check your internet and try again."));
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
      const wasInRoom = !!state.room;
      state.ws = null;
      if (wasInRoom) {
        leaveRoom(false);
        toast('Lost connection to the room.');
      }
    };
  });
}

function send(msg) {
  if (state.ws && state.ws.readyState === WebSocket.OPEN) state.ws.send(JSON.stringify(msg));
}

function onMessage(msg) {
  switch (msg.t) {
    case 'joined':
      state.me = msg.you;
      state.room = msg.room;
      renderLobby();
      show('lobby');
      break;
    case 'room':
      state.room = msg.room;
      renderLobby();
      break;
    case 'closed':
      leaveRoom(false);
      toast(msg.reason || 'The room was closed.');
      break;
    case 'error':
      $('start-error').textContent = msg.msg;
      break;
  }
}

function leaveRoom(notifyServer = true) {
  if (notifyServer) send({ t: 'leave' });
  state.room = null;
  state.me = null;
  show('start');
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

function memberEl(m) {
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
  $('play').disabled = !isHost || waiting > 0 || alone;
  $('lobby-status').textContent = alone
    ? 'Send your friends the invite code below.'
    : waiting > 0
      ? `Waiting for ${waiting} ${waiting === 1 ? 'friend' : 'friends'} to finish copying the movie.`
      : isHost
        ? 'Everyone is ready.'
        : 'Everyone is ready. Waiting for the host to press play.';
}

$('copy-code').addEventListener('click', async () => {
  if (!state.room) return;
  await navigator.clipboard.writeText(state.room.code);
  toast('Code copied. Send it to your friends.');
});

$('play').addEventListener('click', () => {
  toast('Playback arrives in step 3.');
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
})();
