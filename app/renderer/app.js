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
  for (const id of ['start', 'host', 'lobby', 'live']) $(`screen-${id}`).hidden = id !== screen;
  document.body.classList.toggle('watching', screen === 'live');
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
      state.lengthSent = null;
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
        if (state.viewing) showLiveChat(msg.msg);
      }
      break;
    case 'playback':
      onPlayback(msg);
      break;
    case 'sync':
      state.drifts[msg.from] = { drift: Number(msg.drift) || 0, at: Date.now() };
      break;
    case 'signal':
      if (msg.s === 's') {
        // 's' = screen sharing connections.
        if (state.screen && msg.data) state.screen.onSignal(msg.from, msg.data).catch(() => {});
      } else {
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
  if (state.room && state.screen && state.screen.updateMembers) state.screen.updateMembers(state.room.members.map((m) => m.id));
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
  if (isScreen()) return startScreenShare();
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

// ---------- screen sharing (Stream modes) ----------
// The host plays the movie in their own player and shares that window live; friends (PCs and
// phones) just watch the picture. Nobody copies the file.

function isScreen() {
  return !!state.room && state.room.movie.mode === 'screen';
}

function startScreenShare() {
  const room = state.room;
  const signal = signalFor('s');
  if (state.me === room.hostId) {
    state.screen = new window.CWScreen.ScreenHost({
      iceServers: state.iceServers,
      me: state.me,
      quality: room.movie.quality,
      signal,
      onChange: () => {
        renderLobbyThrottled();
        if (state.playerOpen && state.room && state.room.playback) updateOverlay(state.room.playback, serverNow());
      },
    });
    syncMembers();
  } else {
    state.screen = new window.CWScreen.ScreenViewer({
      iceServers: state.iceServers,
      hostId: room.hostId,
      signal,
      onStream: (stream) => attachLive(stream),
      onChange: () => {
        renderLive();
        renderLobbyThrottled();
      },
    });
    state.screen.start();
    // Nothing to copy: ready straight away.
    send({ t: 'progress', pct: 100, ready: true });
    maybeOpenPlayer(); // joined while the movie is already on: watch right away
  }
}

// A message for the host, who is usually looking at the player (the main window is hidden).
function hostNotice(text) {
  toast(text, 8000);
  if (state.playerOpen) window.cwPlayer.toast({ text });
}

// Host: capture the player window and its sound once the movie is open.
async function startCapture() {
  if (!isScreen() || !state.screen || state.me !== state.room.hostId || state.capture) return;
  state.capture = 'starting';
  try {
    const original = state.room.movie.quality !== '1080p';
    // Sound: only the movie player's, so voice chat and other sounds on this PC stay out of the
    // stream (friends would hear themselves). If that's not possible, the whole PC's sound.
    const movieSound = await startMovieAudio();
    const captured = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: original ? 60 : 30, max: 60 } },
      // Movie sound as it is: no call-style echo or noise filtering.
      audio: movieSound ? false : { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2 },
    });
    const stream = new MediaStream([...captured.getVideoTracks(), ...(movieSound ? [movieSound] : captured.getAudioTracks())]);
    if (state.capture !== 'starting') {
      stream.getTracks().forEach((t) => t.stop()); // the movie closed while we were starting
      stopMovieAudio();
      return;
    }
    state.capture = stream;
    stream.getVideoTracks()[0].addEventListener('ended', () => {
      if (state.capture === stream) stopCapture();
    });
    await state.screen.setStream(stream);
    if (!stream.getAudioTracks().length) hostNotice('Sharing the picture, but the sound could not be captured.');
    else if (!movieSound) hostNotice("Sharing your PC's sound: friends may also hear your voice chat.");
  } catch (err) {
    state.capture = null;
    stopMovieAudio();
    hostNotice(`Couldn't share the movie: ${err.message || err}`);
  }
}

function stopCapture() {
  const stream = state.capture;
  state.capture = null;
  if (stream && typeof stream !== 'string') stream.getTracks().forEach((t) => t.stop());
  stopMovieAudio();
  if (state.screen && state.screen.setStream) state.screen.setStream(null);
}

// The movie player's sound as a track (Windows: movie-audio.exe). Null if it can't be done.
let movieAudio = null; // { ctx, node, track }
async function startMovieAudio() {
  stopMovieAudio();
  let started;
  try {
    started = await window.circlewatch.movieAudio.start();
  } catch {
    return null;
  }
  if (!started || !started.ok) return null;
  try {
    const ctx = new AudioContext({ sampleRate: 48000, latencyHint: 'interactive' });
    await ctx.audioWorklet.addModule('movie-audio-worklet.js');
    const node = new AudioWorkletNode(ctx, 'pcm-player', { numberOfInputs: 0, outputChannelCount: [2] });
    const dest = ctx.createMediaStreamDestination();
    dest.channelCount = 2;
    node.connect(dest);
    await ctx.resume().catch(() => {});
    movieAudio = { ctx, node, track: dest.stream.getAudioTracks()[0] };
    return movieAudio.track;
  } catch (err) {
    console.warn('movie sound:', err);
    window.circlewatch.movieAudio.stop();
    return null;
  }
}

function stopMovieAudio() {
  const m = movieAudio;
  movieAudio = null;
  window.circlewatch.movieAudio.stop();
  if (m) {
    m.track.stop();
    m.ctx.close().catch(() => {});
  }
}

window.circlewatch.movieAudio.onChunk((chunk) => {
  if (!movieAudio) return;
  const copy = new Uint8Array(chunk); // its own, aligned buffer
  movieAudio.node.port.postMessage(copy.buffer, [copy.buffer]);
});

// Friend: show the host's shared screen.
function attachLive(stream) {
  const video = $('live-video');
  if (video.srcObject !== stream) video.srcObject = stream;
  if (state.viewing) playLive();
  renderLive();
}

function playLive() {
  const video = $('live-video');
  video.play().then(
    () => ($('live-unmute').hidden = true),
    () => {
      // Sound needs a click first: start muted and offer to turn it on.
      video.muted = true;
      video.play().catch(() => {});
      $('live-unmute').hidden = false;
    },
  );
}

function openViewer() {
  if (state.viewing) return;
  state.viewing = true;
  show('live');
  $('live-title').textContent = prettyTitle(state.room.movie.name);
  const screen = state.screen;
  if (screen && screen.stream) attachLive(screen.stream);
  nudgeLive();
  renderLive();
}

function closeViewer() {
  if (!state.viewing) return;
  state.viewing = false;
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  $('live-video').pause();
  if (state.room) {
    show('lobby');
    renderLobby();
  }
}

/** The movie's length for guests of a live stream: the host's player shares it. */
function liveLength() {
  const room = state.room;
  if (!room) return 0;
  return Number(room.length) || Number(room.movie.duration) || (room.hd && Number(room.hd.duration)) || 0;
}

let liveDrag = null; // position (s) while dragging the scrubber
function renderLiveTime() {
  if (!state.viewing || !state.room) return;
  const pb = state.room.playback;
  const length = liveLength();
  const pos = liveDrag != null ? liveDrag : pb ? Math.max(0, expectedPosition(pb, serverNow())) : 0;
  const shown = length ? Math.min(pos, length) : pos;
  const frac = length ? Math.min(1, shown / length) : 0;
  $('live-scrub-fill').style.width = `${frac * 100}%`;
  $('live-scrub-knob').style.left = `${frac * 100}%`;
  const scrub = $('live-scrub');
  scrub.classList.toggle('disabled', !length || !pb);
  scrub.setAttribute('aria-valuemax', String(Math.round(length)));
  scrub.setAttribute('aria-valuenow', String(Math.round(shown)));
  scrub.setAttribute('aria-valuetext', formatTime(shown));
  const time = $('live-time');
  time.replaceChildren(document.createTextNode(formatTime(shown)));
  if (length) {
    const total = document.createElement('span');
    total.className = 'total';
    total.textContent = ` / ${formatTime(length)}`;
    time.append(total);
  }
}
setInterval(renderLiveTime, 250);

/** Jump the whole room (the host's player follows it, so everyone sees it live). */
function liveSeek(position) {
  const pb = state.room && state.room.playback;
  const length = liveLength();
  if (!pb) return;
  const target = Math.max(0, length ? Math.min(position, length - 1) : position);
  send({ t: 'control', action: 'seek', position: target });
  toast(`Jumped to ${formatTime(target)} for everyone`, 1500);
}
function liveSkip(by) {
  const pb = state.room && state.room.playback;
  if (pb) liveSeek(expectedPosition(pb, serverNow()) + by);
}

(() => {
  const scrub = $('live-scrub');
  const tip = $('live-scrub-tip');
  const at = (e) => {
    const r = scrub.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width));
    return { frac, pos: frac * liveLength() };
  };
  const showTip = (e) => {
    if (!liveLength()) return (tip.hidden = true);
    const { frac, pos } = at(e);
    tip.hidden = false;
    tip.textContent = formatTime(pos);
    tip.style.left = `${frac * 100}%`;
  };
  scrub.addEventListener('pointermove', (e) => {
    showTip(e);
    if (liveDrag == null) return;
    liveDrag = at(e).pos;
    renderLiveTime();
  });
  scrub.addEventListener('pointerleave', () => liveDrag == null && (tip.hidden = true));
  scrub.addEventListener('pointerdown', (e) => {
    if (!liveLength() || !(state.room && state.room.playback)) return;
    scrub.setPointerCapture(e.pointerId);
    scrub.classList.add('dragging');
    liveDrag = at(e).pos;
    showTip(e);
    renderLiveTime();
  });
  const end = () => {
    if (liveDrag == null) return;
    const target = liveDrag;
    liveDrag = null;
    scrub.classList.remove('dragging');
    tip.hidden = true;
    liveSeek(target);
  };
  scrub.addEventListener('pointerup', end);
  scrub.addEventListener('pointercancel', () => {
    liveDrag = null;
    scrub.classList.remove('dragging');
    tip.hidden = true;
  });
  scrub.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      e.stopPropagation();
      liveSkip(e.key === 'ArrowLeft' ? -10 : 10);
    }
  });
})();
$('live-back').addEventListener('click', () => liveSkip(-10));
$('live-fwd').addEventListener('click', () => liveSkip(10));

function renderLive() {
  if (!state.viewing || !state.room) return;
  renderLiveTime();
  const screen = state.screen;
  const host = memberById(state.room.hostId);
  const hostName = host ? host.name : 'The host';
  let wait = null;
  if (!screen || screen.state === 'waiting' || screen.state === 'connecting' || screen.state === 'new') wait = `Connecting to ${hostName}…`;
  else if (screen.state === 'failed' || screen.state === 'disconnected')
    wait = state.relay ? `Lost the connection to ${hostName}. Trying again…` : `Can't reach ${hostName}: your networks may block a direct connection. Trying again…`;
  else if (!screen.live) wait = host && host.away ? `${hostName} seems to be away.` : `Waiting for ${hostName}'s picture…`;
  $('live-wait').hidden = !wait;
  if (wait) $('live-wait-text').textContent = wait;
  const playing = !!(state.room.playback && state.room.playback.playing);
  const toggle = $('live-toggle');
  toggle.setAttribute('aria-label', playing ? 'Pause for everyone' : 'Play for everyone');
  toggle.innerHTML = playing
    ? '<svg viewBox="0 0 24 24" aria-hidden="true"><rect class="fill" x="6" y="4" width="4" height="16" rx="1"/><rect class="fill" x="14" y="4" width="4" height="16" rx="1"/></svg>'
    : '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="fill" d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/></svg>';
}

function showLiveChat(entry) {
  const div = document.createElement('div');
  div.className = 'msg';
  const name = document.createElement('b');
  name.style.color = entry.color;
  name.textContent = entry.name;
  div.append(name, document.createTextNode(entry.text));
  const box = $('live-chat');
  box.append(div);
  while (box.children.length > 5) box.firstChild.remove();
  setTimeout(() => div.remove(), 8000);
}

// Controls hide after a few seconds without the mouse moving.
let liveIdleTimer;
function nudgeLive() {
  const el = $('screen-live');
  el.classList.remove('idle');
  clearTimeout(liveIdleTimer);
  liveIdleTimer = setTimeout(() => {
    if (document.activeElement !== $('live-chat-input')) el.classList.add('idle');
  }, 3000);
}
$('screen-live').addEventListener('mousemove', nudgeLive);
$('live-toggle').addEventListener('click', () => {
  const pb = state.room && state.room.playback;
  if (!pb) return;
  send(pb.playing ? { t: 'control', action: 'pause', position: expectedPosition(pb, serverNow()) } : { t: 'control', action: 'play', position: pb.position });
});
$('live-unmute').addEventListener('click', () => {
  const video = $('live-video');
  video.muted = false;
  video.play().catch(() => {});
  $('live-unmute').hidden = true;
});
$('live-volume').addEventListener('input', (e) => {
  const video = $('live-video');
  video.volume = Number(e.target.value);
  if (video.volume > 0 && video.muted) {
    video.muted = false;
    $('live-unmute').hidden = true;
  }
});
const toggleLiveFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : $('screen-live').requestFullscreen()).catch(() => {});
$('live-fullscreen').addEventListener('click', toggleLiveFullscreen);
$('live-video').addEventListener('dblclick', toggleLiveFullscreen);
$('live-leave').addEventListener('click', closeViewer);
$('live-chat-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const text = $('live-chat-input').value.trim();
  if (text) send({ t: 'chat', text });
  $('live-chat-input').value = '';
});
$('live-chat-input').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    $('live-chat-input').blur();
  }
});
document.addEventListener('keydown', (e) => {
  if (!state.viewing || e.target === $('live-chat-input')) return;
  if (e.key === ' ') {
    e.preventDefault();
    $('live-toggle').click();
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    liveSkip(e.key === 'ArrowLeft' ? -10 : 10);
  } else if (e.key === 't' || e.key === 'T') {
    e.preventDefault();
    nudgeLive();
    $('live-chat-input').focus();
  } else if (e.key === 'f' || e.key === 'F') toggleLiveFullscreen();
  else if (e.key === 'Escape' && !document.fullscreenElement) closeViewer();
});

// Host of an Original room: when a phone joins, make a 1080p version for the phones.
async function maybePreparePhoneVersion() {
  const room = state.room;
  if (!room || isScreen() || state.me !== room.hostId || is1080p() || state.phoneSwarm || state.preparingPhones) return;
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
  stopCapture();
  closeViewer();
  if (state.screen) state.screen.close();
  state.screen = null;
  $('live-video').srcObject = null;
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
    send({ t: 'join', code, name: myName(), device: 'pc', caps: ['screen'] });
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
  $('dropzone').classList.add('has-file');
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
    const choice = document.querySelector('input[name="mode"]:checked').value; // e.g. "screen-1080p"
    const [mode, quality] = choice.split('-');
    const movie = { name: state.movie.name, size: state.movie.size, mode, quality: quality || 'original' };
    state.converting = null;
    if (mode === 'stream' && quality === '1080p') {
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
  let status = ready ? 'Ready' : canStart ? `Ready · ${Math.floor(m.progress)}%` : `${Math.floor(m.progress)}%`;
  // Screen sharing: the host sees who is receiving the picture.
  if (isScreen() && state.screen && state.screen.isWatching && m.id !== state.room.hostId) {
    status = state.screen.isWatching(m.id) ? 'Connected' : m.away ? 'Away' : 'Connecting…';
  }
  li.querySelector('.member-status').textContent = m.id === state.room.hostId ? (isScreen() ? 'Host' : `${status} · host`) : status;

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
  const quality = room.movie.quality === '1080p' ? '1080p' : 'Original quality';
  const how = isScreen() ? `Live stream · ${quality}` : room.movie.mode === 'stream' ? `Streaming · ${quality}` : 'Download first';
  const people = `${room.members.length} ${room.members.length === 1 ? 'person' : 'people'}`;
  $('lobby-meta').textContent = [formatBytes(room.movie.size), how, people].filter(Boolean).join(' · ');
  $('room-code').textContent = room.code;

  const list = $('members');
  list.replaceChildren(...room.members.map(memberEl));

  // Screen sharing: friends need nothing before the start, so nobody is waited for.
  const waiting = isScreen() ? 0 : room.members.filter((m) => !(m.ready || m.progress >= 100)).length;
  const isHost = state.me === room.hostId;
  const alone = room.members.length < 2;
  const started = !!room.playback;
  $('play-label').textContent = started ? (isHost ? 'Back to the movie' : 'Watch now') : alone && isHost ? 'Play' : 'Play when ready';
  // The host can start on their own, too: friends who join later come straight in.
  $('play').disabled = started ? !haveMovie() : !isHost || waiting > 0;
  // The player settings only matter on the PC that plays the file.
  const playsFile = !isScreen() || isHost;
  $('separate-player-row').hidden = !playsFile;
  $('show-log').hidden = !playsFile;
  const copy = state.copy;
  let status;
  if (isScreen()) {
    const screen = state.screen;
    if (isHost) {
      const n = screen && screen.watching ? screen.watching : 0;
      if (started) status = `Your movie is live. ${n === 1 ? '1 friend is' : `${n} friends are`} watching.`;
      else if (alone) status = 'Press Play to start, even on your own. Friends who join later see it live.';
      else status = 'Press Play when everyone is here. Your player window is shared live, with its sound.';
    } else {
      const host = memberById(room.hostId);
      const hostName = host ? host.name : 'the host';
      const linked = screen && screen.state === 'connected';
      if (started) status = linked ? `${hostName}'s movie is live.` : `Connecting to ${hostName}…`;
      else status = linked ? `Connected. The movie starts when ${hostName} presses Play.` : `Connecting to ${hostName}…`;
    }
  } else if (copy && copy.error) {
    status = copy.error;
  } else if (copy && !copy.done && !(isStreaming() && copy.streamReady)) {
    const left = ((100 - copy.pct) / 100) * room.movie.size;
    const eta = copy.bytesPerSec ? formatDuration(left / copy.bytesPerSec) : '';
    const from = copy.peers > 1 ? ` from ${copy.peers} people` : '';
    status = copy.bytesPerSec
      ? `${isStreaming() ? 'Buffering' : 'Copying the movie'}: ${formatBytes(copy.bytesPerSec)}/s${from}${eta && !isStreaming() ? `, ${eta}` : ''}.`
      : connectingText(room);
  } else if (alone && !started) {
    status = 'Send your friends the invite code below, or press Play to watch on your own.';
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
  $('lobby-status').classList.toggle('error-text', !isScreen() && !!(copy && copy.error));
  $('show-file').hidden = !(copy && copy.done && copy.path);
}

$('show-file').addEventListener('click', () => {
  if (state.copy && state.copy.path) window.circlewatch.showInFolder(state.copy.path);
});

$('copy-code').addEventListener('click', async () => {
  if (!state.room) return;
  // Just the code, ready to paste.
  await navigator.clipboard.writeText(state.room.code);
  toast(`Copied ${state.room.code}`, 2000);
});

$('play').addEventListener('click', () => {
  if (state.room && state.room.playback) maybeOpenPlayer(); // rejoin a movie in progress
  else send({ t: 'control', action: 'start' });
});

// ---------- updates ----------
// Installed app: checks GitHub for a newer version; one click downloads it, another restarts.

let updateState = { state: 'idle' };
function renderUpdate(s) {
  updateState = s || updateState;
  const u = updateState;
  const btn = $('update-btn');
  const label = {
    dev: 'Updates: installed app only',
    idle: 'Check for updates',
    checking: 'Checking…',
    latest: `Up to date · v${u.version}`,
    available: `Update to v${u.next}`,
    downloading: `Downloading… ${u.percent || 0}%`,
    ready: 'Restart to update',
    error: 'Check for updates',
    unavailable: 'Updates unavailable',
  }[u.state] || 'Check for updates';
  $('update-label').textContent = label;
  btn.classList.toggle('ready', u.state === 'available' || u.state === 'ready');
  btn.classList.toggle('busy', u.state === 'checking' || u.state === 'downloading');
  btn.disabled = ['dev', 'checking', 'downloading', 'unavailable'].includes(u.state);
  btn.title = u.state === 'error' ? `Last check failed: ${u.message || 'unknown error'}` : `CircleWatch v${u.version || ''}`;
}
window.circlewatch.updates.onStatus((s) => {
  const before = updateState.state;
  renderUpdate(s);
  if (s.state === 'available' && before !== 'available') toast(`CircleWatch ${s.next} is out. Press "Update" at the top.`, 6000);
  if (s.state === 'error' && before === 'checking') toast("Couldn't check for updates. Try again later.", 4000);
});
window.circlewatch.updates.status().then(renderUpdate);
$('update-btn').addEventListener('click', async () => {
  const s = updateState.state;
  if (s === 'available') return window.circlewatch.updates.download();
  if (s === 'ready') {
    if (state.room && !confirm('Restarting leaves the room. Update now?')) return;
    if (state.room) leaveRoom();
    return window.circlewatch.updates.install();
  }
  renderUpdate({ ...updateState, state: 'checking' });
  const result = await window.circlewatch.updates.check();
  renderUpdate(result);
  if (result.state === 'latest') toast(`You have the newest version (${result.version}).`);
});

// ---------- startup ----------

(async () => {
  const cfg = await window.circlewatch.config();
  state.serverUrl = cfg.serverUrl;
  state.pieceSize = cfg.pieceSize;
  try {
    $('my-name').value = localStorage.getItem('name') || '';
  } catch {}
  const nameAvatar = () => ($('name-avatar').textContent = ($('my-name').value.trim()[0] || '?').toUpperCase());
  nameAvatar();
  $('my-name').addEventListener('input', nameAvatar);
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
  if (isScreen()) return !!state.screen; // friends watch the host's stream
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
  if (isScreen() && state.me !== state.room.hostId) return openViewer();
  opening = true;
  try {
    await window.cwPlayer.open(await moviePath());
    state.playerOpen = true;
    seekCooldownUntil = 0;
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, TICK_MS);
    tick();
    // Screen sharing: friends get the player window at the size it has on screen, so go full
    // screen (full resolution, no window frame), then share it.
    if (isScreen()) {
      window.cwPlayer.fullScreen();
      setTimeout(startCapture, 1200);
    }
  } catch (err) {
    toast(`Couldn't open the player: ${err.message || err}`);
  } finally {
    opening = false;
  }
}

function closePlayer() {
  clearInterval(tickTimer);
  tickTimer = null;
  stopCapture();
  closeViewer();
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
  stopCapture();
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
  if (who && pb.by !== state.me && text && state.viewing) showLiveChat({ name: who.name, color: who.color, text });
  renderLobby();
  renderLive();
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
  // Host: guests of a live stream need the movie's length to jump around.
  if (state.me === state.room.hostId && local.duration > 0 && Math.abs((state.room.length || 0) - local.duration) >= 1 && state.lengthSent !== Math.round(local.duration)) {
    state.lengthSent = Math.round(local.duration);
    send({ t: 'length', length: local.duration });
  }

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
  // Screen sharing: friends see exactly what the host's player shows, so "in sync" = connected.
  const live = isScreen() && state.screen && state.screen.isWatching;
  const fresh = (d, id) => (live && id !== state.room.hostId ? state.screen.isWatching(id) : d && Date.now() - d.at < 5000 && Math.abs(d.drift) < 0.3);
  const countdown = pb.playing && now < pb.at && pb.action === 'start' ? Math.ceil((pb.at - now) / 1000) : null;
  window.cwPlayer.updateOverlay({
    title: prettyTitle(state.room.movie.name),
    live: isScreen(), // the host's player is being shared live
    members: members.map((m) => {
      const d = state.drifts[m.id];
      let sync = m.away ? 'reconnecting' : !d || Date.now() - d.at > 5000 ? '' : Math.abs(d.drift) < 0.3 ? 'synced' : 'catching up';
      if (live && m.id !== state.room.hostId && !m.away) sync = state.screen.isWatching(m.id) ? 'synced' : 'connecting';
      return { id: m.id, name: m.name, color: m.color, device: m.device, sync };
    }),
    me: state.me,
    chat: state.chat || [],
    running: pb.playing,
    countdown,
    inSync: members.filter((m) => fresh(state.drifts[m.id], m.id)).length,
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
  toast(mode === 'window' ? 'The movie opens in a separate window; this one stays open next to it.' : 'The movie opens in place of this window.', 5000);
}
$('separate-player').addEventListener('change', (e) => switchPlayerMode(e.target.checked ? 'window' : 'embedded'));
window.cwPlayer.getMode().then((mode) => ($('separate-player').checked = mode === 'window'));

$('show-log').addEventListener('click', () => window.cwPlayer.showLog());
