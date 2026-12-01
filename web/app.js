// CircleWatch for phones: join (or host) a room, watch in sync, chat.
//
// Phones watch the 1080p version when the host's PC makes one (4-second chunks, played with
// hls.js), or the original file when the phone can play it (MP4/MOV/WebM, played through a
// small service worker). Phones only download; they never share pieces on, to spare mobile
// data and battery. A phone can also host: friends then stream the file straight from it.

(function () {
  const $ = (id) => document.getElementById(id);
  const $$ = (sel) => [...document.querySelectorAll(sel)];
  const { correction, expectedPosition, isRunning, formatTime, ClockSync } = window.CWSync;
  const PIECE = 1024 * 1024;
  // ?relay=only: always use the relay (to check it works, e.g. on Wi-Fi).
  const RELAY_ONLY = new URLSearchParams(location.search).get('relay') === 'only';
  const RING = 2 * Math.PI * 29;
  const PLAYABLE = { mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm' };
  const VIDEO_EXT = ['mkv', 'mp4', 'm4v', 'mov', 'avi', 'webm', 'ts', 'm2ts', 'mts', 'wmv', 'mpg', 'mpeg'];

  const state = {
    ws: null,
    connecting: null,
    me: null,
    token: null,
    room: null,
    chat: [],
    clock: new ClockSync(),
    transfer: null,
    store: null,
    hostFile: null,
    copy: null,
    reconnecting: false,
    watching: false,
    drifts: {},
  };

  // ---------- helpers ----------

  const ext = (name) => (/\.([a-z0-9]+)$/i.exec(name || '') || [])[1]?.toLowerCase() || '';
  const prettyTitle = (name) => name.replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ').trim();
  const isHost = () => state.room && state.me === state.room.hostId;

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

  let toastTimer;
  function toast(text, ms = 2800) {
    const el = $('global-toast');
    el.textContent = text;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (el.hidden = true), ms);
  }

  let stageToastTimer;
  function stageToast(text, member) {
    if (!state.watching) return toast(text);
    const el = $('toast');
    el.replaceChildren();
    if (member) el.append(avatarEl(member));
    el.append(document.createTextNode(text));
    el.hidden = false;
    clearTimeout(stageToastTimer);
    stageToastTimer = setTimeout(() => (el.hidden = true), 2500);
  }

  function avatarEl(m) {
    const el = document.createElement('div');
    el.className = 'avatar';
    el.style.background = m.color;
    el.textContent = (m.name[0] || '?').toUpperCase();
    return el;
  }

  function show(screen) {
    for (const id of ['join', 'host', 'lobby', 'watch']) $(`screen-${id}`).hidden = id !== screen;
    state.watching = screen === 'watch';
    window.scrollTo(0, 0);
  }

  function myName() {
    return $('my-name').value.trim() || 'Guest';
  }

  // ---------- connection to the room server ----------

  function connect() {
    if (state.ws && state.ws.readyState === WebSocket.OPEN) return Promise.resolve();
    if (state.connecting) return state.connecting;
    state.connecting = new Promise((resolve, reject) => {
      const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}`);
      const slow = setTimeout(() => toast('Waking up the server. The first time can take up to a minute…', 8000), 3000);
      const done = () => {
        clearTimeout(slow);
        state.connecting = null;
      };
      ws.onopen = () => {
        done();
        state.ws = ws;
        startClockSync();
        resolve();
      };
      ws.onerror = () => {
        done();
        reject(new Error("Can't reach CircleWatch. Check your internet and try again."));
      };
      ws.onmessage = (e) => {
        try {
          onMessage(JSON.parse(e.data));
        } catch (err) {
          console.error(err);
        }
      };
      ws.onclose = () => {
        if (state.ws !== ws && state.ws) return;
        state.ws = null;
        if (state.room) reconnect();
      };
    });
    return state.connecting;
  }

  const send = (msg) => state.ws && state.ws.readyState === WebSocket.OPEN && state.ws.send(JSON.stringify(msg));

  async function reconnect() {
    if (state.reconnecting) return;
    state.reconnecting = true;
    render();
    const code = state.room && state.room.code;
    for (let attempt = 0; attempt < 20 && state.reconnecting && state.room; attempt++) {
      await new Promise((r) => setTimeout(r, attempt === 0 ? 500 : 2000));
      try {
        await connect();
        send({ t: 'resume', code, token: state.token });
        return;
      } catch {}
    }
    if (state.reconnecting) {
      state.reconnecting = false;
      leaveRoom(false);
      toast('Lost connection to the room.');
    }
  }

  let clockTimer;
  function startClockSync() {
    clearInterval(clockTimer);
    state.clock = new ClockSync();
    let n = 0;
    const ping = () => send({ t: 'time', id: performance.now() });
    const burst = setInterval(() => {
      ping();
      if (++n >= 6) clearInterval(burst);
    }, 150);
    clockTimer = setInterval(ping, 10000);
  }
  const serverNow = () => state.clock.serverNow();

  function onMessage(msg) {
    switch (msg.t) {
      case 'joined': {
        const resumed = state.reconnecting;
        state.reconnecting = false;
        state.token = msg.token;
        state.iceServers = msg.iceServers;
        state.relay = !!msg.relay;
        state.me = msg.you;
        state.room = msg.room;
        state.chat = msg.chat || [];
        if (resumed) {
          syncMembers();
          render();
          toast('Reconnected.');
          break;
        }
        state.drifts = {};
        keepAwake(); // from here on: a sleeping phone stops sharing and receiving
        history.replaceState(null, '', `/join/${msg.room.code}${location.search}`);
        show('lobby');
        startSharing().catch((err) => {
          state.copy = { error: err.message || String(err) };
          render();
        });
        render();
        break;
      }
      case 'room': {
        const hadHd = state.room && state.room.hd;
        state.room = msg.room;
        syncMembers();
        // The host just made a 1080p version: phones that couldn't play the original switch to it.
        if (!hadHd && msg.room.hd && !isHost() && state.groupId !== 'h') startSharing();
        render();
        break;
      }
      case 'time': {
        const sentAt = Number(msg.id);
        const receivedAt = performance.now();
        const shift = Date.now() - receivedAt;
        state.clock.addSample(sentAt + shift, msg.now, receivedAt + shift);
        break;
      }
      case 'playback':
        onPlayback(msg);
        break;
      case 'sync':
        state.drifts[msg.from] = { drift: Number(msg.drift) || 0, at: Date.now() };
        break;
      case 'chat':
        if (msg.msg) {
          state.chat = [...state.chat, msg.msg].slice(-50);
          renderChat(true);
        }
        break;
      case 'signal':
        if (msg.s === 's') {
          if (state.screen && msg.data) state.screen.onSignal(msg.from, msg.data).catch(() => {});
        } else if (state.transfer && msg.data && (msg.s || 'o') === state.groupId) state.transfer.onSignal(msg.from, msg.data).catch(() => {});
        break;
      case 'resume-failed':
        state.reconnecting = false;
        leaveRoom(false);
        toast("Couldn't get back into the room. It may have closed.");
        break;
      case 'closed':
        leaveRoom(false);
        toast(msg.reason || 'The room was closed.', 4000);
        break;
      case 'error':
        $(state.hostFile && !$('screen-host').hidden ? 'host-error' : 'join-error').textContent = msg.msg;
        break;
    }
  }

  function leaveRoom(notify = true) {
    if (notify) send({ t: 'leave' });
    stopPlayer();
    stopSharing();
    state.room = null;
    state.me = null;
    state.reconnecting = false;
    releaseWakeLock();
    history.replaceState(null, '', '/');
    show('join');
  }

  // ---------- phone storage: pieces kept in memory, only around what's playing ----------

  class MemoryStore {
    constructor({ behind, keepTail }) {
      this.map = new Map();
      this.waiters = new Map();
      this.behind = behind;
      this.keepTail = keepTail;
    }

    async open(_name, sizeOrCount) {
      this.count = this.keepTail ? Math.ceil(sizeOrCount / PIECE) : sizeOrCount;
      const zeros = new Uint8Array(this.count);
      let bin = '';
      for (let i = 0; i < zeros.length; i += 0x8000) bin += String.fromCharCode.apply(null, zeros.subarray(i, i + 0x8000));
      return { have: btoa(bin), done: false, path: '' };
    }

    has(i) {
      return this.map.has(i);
    }

    async writePiece(i, data) {
      this.map.set(i, data);
      for (const resolve of this.waiters.get(i) || []) resolve(data);
      this.waiters.delete(i);
      this.evict();
      return { done: false, path: '' };
    }

    async readPiece(i) {
      return this.map.get(i);
    }

    wait(i) {
      if (this.map.has(i)) return Promise.resolve(this.map.get(i));
      return new Promise((resolve) => {
        if (!this.waiters.has(i)) this.waiters.set(i, []);
        this.waiters.get(i).push(resolve);
      });
    }

    /** Drop what's well behind the player and anything beyond the fetch window. */
    evict() {
      const swarm = state.transfer;
      if (!swarm) return;
      const from = swarm.urgentFrom - this.behind;
      const to = swarm.urgentFrom + swarm.maxAhead + 8;
      for (const i of [...this.map.keys()]) {
        const tail = this.keepTail && i >= this.count - 2;
        if ((i < from || i > to) && !tail && !this.waiters.has(i)) {
          this.map.delete(i);
          swarm.forget(i);
        }
      }
    }

    async close() {
      this.map.clear();
    }
  }

  // ---------- sharing ----------

  const signalFor = (groupId) => (to, data) => send({ t: 'signal', to, data, s: groupId });

  function syncMembers() {
    if (!state.transfer || !state.room) return;
    const room = state.room;
    const ids = room.members
      .filter((m) => {
        if (m.id === room.hostId) return true;
        if (state.groupId === 'o') return m.device !== 'phone' || isHost();
        return m.device !== 'phone' || isHost(); // phones only connect to members who can send them something
      })
      .map((m) => m.id);
    state.transfer.updateMembers(ids);
  }

  function stopSharing() {
    if (state.screen) state.screen.close();
    state.screen = null;
    if (state.transfer) state.transfer.close();
    state.transfer = null;
    state.store = null;
    state.groupId = null;
    state.copy = null;
  }

  async function sha256Hex(bytes) {
    const d = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, '0')).join('');
  }

  const isScreen = () => !!state.room && state.room.movie.mode === 'screen';

  async function startSharing() {
    stopPlayer();
    stopSharing();
    const room = state.room;
    if (isScreen()) {
      // The host's PC shares its player live: just watch the picture.
      state.copy = { pct: 100, ready: true };
      state.screen = new window.CWScreen.ScreenViewer({
        iceServers: state.iceServers,
        hostId: room.hostId,
        signal: signalFor('s'),
        onStream: (stream) => {
          if (state.watching) video.srcObject = stream;
        },
        onChange: renderThrottled,
      });
      state.screen.start();
      send({ t: 'progress', pct: 100, ready: true });
      render();
      return;
    }
    if (isHost()) {
      // Hosting from this phone: read pieces straight from the chosen file.
      const file = state.hostFile;
      const hashes = new Map();
      const readPiece = async (i) => {
        const data = new Uint8Array(await file.slice(i * PIECE, Math.min(file.size, (i + 1) * PIECE)).arrayBuffer());
        if (!hashes.has(i)) hashes.set(i, await sha256Hex(data));
        return { data, hash: hashes.get(i) };
      };
      state.groupId = 'o';
      state.transfer = new window.CWSwarm.Swarm({
        iceServers: state.iceServers,
        relayOnly: RELAY_ONLY,
        onLinkChange: renderThrottled,
        me: state.me,
        hostId: room.hostId,
        movie: room.movie,
        pieceSize: PIECE,
        mode: 'stream',
        signal: signalFor('o'),
        host: { readPiece, hashes: async (list) => Promise.all(list.map(async (i) => [i, (await readPiece(i)).hash])) },
      });
      await state.transfer.start();
      syncMembers();
      return;
    }

    let groupId = null;
    if (room.hd) groupId = 'h';
    else if (PLAYABLE[ext(room.movie.name)] && 'serviceWorker' in navigator) groupId = 'o';
    state.copy = { pct: 0, ready: false, unplayable: !groupId };
    if (!groupId) {
      render();
      return; // waiting for the host's PC to make a 1080p version
    }
    const hd = groupId === 'h';
    const store = new MemoryStore(hd ? { behind: 8 } : { behind: 40, keepTail: true });
    state.store = store;
    state.groupId = groupId;
    const swarm = new window.CWSwarm.Swarm({
        iceServers: state.iceServers,
        relayOnly: RELAY_ONLY,
        onLinkChange: renderThrottled,
      me: state.me,
      hostId: room.hostId,
      movie: room.movie,
      pieceSize: PIECE,
      mode: 'stream',
      leech: true,
      maxAhead: hd ? 45 : 200, // about 3 minutes of 1080p, or 200 MB of the original
      segments: hd ? { count: Math.ceil(room.hd.duration / room.hd.segmentSeconds), segmentSeconds: room.hd.segmentSeconds } : undefined,
      signal: signalFor(groupId),
      store,
      onProgress: (p) => {
        const was = state.copy && state.copy.ready;
        state.copy = { pct: p.pct, ready: p.streamReady, bytesPerSec: p.bytesPerSec, peers: p.peers };
        if (p.streamReady !== was) send({ t: 'progress', pct: p.pct, ready: p.streamReady });
        renderThrottled();
      },
      onError: (message) => {
        state.copy = { ...state.copy, error: message };
        render();
      },
    });
    state.transfer = swarm;
    await swarm.start();
    syncMembers();
  }

  // ---------- playing ----------

  let hls = null;
  let streamId = null;
  const video = $('video');

  function hdPlaylist() {
    const { duration, segmentSeconds } = state.room.hd;
    const count = Math.ceil(duration / segmentSeconds);
    let out = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${segmentSeconds + 1}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n`;
    for (let i = 0; i < count; i++) {
      const dur = i < count - 1 ? segmentSeconds : Math.max(0.04, duration - segmentSeconds * (count - 1));
      out += `#EXTINF:${dur.toFixed(6)},\nseg${String(i).padStart(5, '0')}.ts\n`;
    }
    return `${out}#EXT-X-ENDLIST\n`;
  }

  // hls.js asks this for the playlist and the chunks; the chunks come from the sharing engine.
  class SwarmLoader {
    constructor() {
      this.stats = { aborted: false, loaded: 0, retry: 0, total: 0, chunkCount: 0, bwEstimate: 0, loading: { start: 0, first: 0, end: 0 }, parsing: { start: 0, end: 0 }, buffering: { start: 0, first: 0, end: 0 } };
      this.aborted = false;
    }
    destroy() {
      this.aborted = true;
    }
    abort() {
      this.aborted = true;
      this.stats.aborted = true;
    }
    getCacheAge() {
      return null;
    }
    getResponseHeader() {
      return null;
    }
    load(context, _config, callbacks) {
      this.context = context;
      const stats = this.stats;
      stats.loading.start = performance.now();
      // (Always answer asynchronously: hls.js isn't ready for an answer during load().)
      const finish = (data) => setTimeout(() => this.deliver(data, context, callbacks), 0);
      this.deliver = (data) => {
        if (this.aborted) return;
        const now = performance.now();
        stats.loading.first = stats.loading.first || now;
        stats.loading.end = now;
        stats.loaded = stats.total = typeof data === 'string' ? data.length : data.byteLength;
        callbacks.onSuccess({ url: context.url, data }, stats, context, null);
      };
      if (context.url.endsWith('index.m3u8')) return finish(hdPlaylist());
      const m = /seg(\d{5})\.ts/.exec(context.url);
      if (!m || !state.store) return callbacks.onError({ code: 404, text: 'Not found' }, context, null, stats);
      const i = Number(m[1]);
      state.transfer.need(i);
      state.store.wait(i).then((d) => finish(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength)));
    }
  }

  // Original quality: the service worker asks us for byte ranges of the movie.
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.addEventListener('message', async (e) => {
      const req = e.data;
      const port = e.ports[0];
      if (!req || req.type !== 'cw-range' || !port) return;
      if (req.streamId !== streamId || !state.store || !state.room) return port.postMessage({ missing: true });
      const total = state.room.movie.size;
      if (req.start >= total) return port.postMessage({ error: 'Out of range' });
      const end = Math.min(req.end == null ? total - 1 : req.end, req.start + 2 * PIECE - 1, total - 1);
      const first = Math.floor(req.start / PIECE);
      const last = Math.floor(end / PIECE);
      state.transfer.need(first);
      const parts = [];
      for (let i = first; i <= last; i++) parts.push(await state.store.wait(i));
      const out = new Uint8Array(end - req.start + 1);
      let pos = 0;
      for (let k = 0; k < parts.length; k++) {
        const pieceStart = (first + k) * PIECE;
        const from = Math.max(req.start, pieceStart) - pieceStart;
        const to = Math.min(end + 1, pieceStart + parts[k].byteLength) - pieceStart;
        out.set(parts[k].subarray(from, to), pos);
        pos += to - from;
      }
      port.postMessage({ data: out.buffer, start: req.start, total, contentType: PLAYABLE[ext(state.room.movie.name)] }, [out.buffer]);
    });
  }

  async function startPlayer() {
    if (isScreen()) {
      if (state.screen && state.screen.stream && video.srcObject !== state.screen.stream) video.srcObject = state.screen.stream;
      return;
    }
    if (isHost()) {
      if (!video.src) video.src = URL.createObjectURL(state.hostFile);
      return;
    }
    if (state.groupId === 'h') {
      if (hls) return;
      if (!window.Hls || !window.Hls.isSupported()) {
        toast('This phone is too old to play the stream (iPhones need iOS 17.1 or newer).', 8000);
        return;
      }
      hls = new window.Hls({
        loader: SwarmLoader,
        maxBufferLength: 40,
        maxMaxBufferLength: 80,
        backBufferLength: 20,
        startPosition: Math.max(0, expectedPosition(state.room.playback, serverNow())),
      });
      hls.on(window.Hls.Events.ERROR, (_e, data) => {
        console.warn('hls', data.type, data.details, data.fatal ? 'fatal' : '', data.error ? String(data.error) : '');
        if (data.fatal && data.type === window.Hls.ErrorTypes.MEDIA_ERROR) hls.recoverMediaError();
      });
      hls.attachMedia(video);
      hls.loadSource(`${location.origin}/cw-hls/index.m3u8`);
    } else if (state.groupId === 'o') {
      if (streamId) return;
      await navigator.serviceWorker.register('/sw.js');
      await navigator.serviceWorker.ready;
      if (!navigator.serviceWorker.controller) {
        await new Promise((r) => navigator.serviceWorker.addEventListener('controllerchange', r, { once: true }));
      }
      streamId = Math.random().toString(36).slice(2);
      video.src = `/cw-stream/${streamId}/${encodeURIComponent(state.room.movie.name)}`;
    }
  }

  function stopPlayer() {
    clearInterval(tickTimer);
    tickTimer = null;
    if (hls) hls.destroy();
    hls = null;
    streamId = null;
    if (video.src && video.src.startsWith('blob:')) URL.revokeObjectURL(video.src);
    video.srcObject = null;
    video.removeAttribute('src');
    video.load();
    releaseWakeLock();
    if (state.watching) show('lobby');
  }

  /** Enter the watching screen. Called from a tap, so the phone allows sound. */
  function watch() {
    show('watch');
    $('screen-watch').classList.toggle('live', isScreen());
    setLandscape();
    startPlayer().then(() => tick());
    video.play().catch(() => {});
    keepAwake();
    clearInterval(tickTimer);
    tickTimer = setInterval(tick, 250);
    renderChat();
  }

  $('tap-start').addEventListener('click', () => {
    $('tap-start').hidden = true;
    video.play().catch(() => {});
  });

  // Keep the screen on while watching.
  let wakeLock = null;
  async function keepAwake() {
    try {
      if ('wakeLock' in navigator && !wakeLock) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => (wakeLock = null));
      }
    } catch {}
  }
  function releaseWakeLock() {
    if (state.room) return; // still in the room: keep the screen on
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    if (!state.room) return;
    keepAwake();
    if (hiddenAt && Date.now() - hiddenAt > 5000 && isHost()) {
      toast('While CircleWatch was in the background, friends could not get the movie from this phone. Keep it open.', 6000);
    }
    hiddenAt = 0;
  });
  // Lobby: refresh the connection status every couple of seconds.
  setInterval(() => state.room && !state.watching && render(), 2000);

  // ---------- sync (same rules as on the PC) ----------

  let tickTimer = null;
  let seekCooldownUntil = 0;
  let lastDriftSent = 0;
  let lastSeq = null;
  let starvingTicks = 0;

  function localState() {
    let cached = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime + 0.1 && video.buffered.end(i) > video.currentTime) cached = video.buffered.end(i) - video.currentTime;
    }
    return {
      position: video.currentTime || 0,
      paused: video.paused,
      duration: isFinite(video.duration) ? video.duration : 0,
      buffering: !video.paused && video.readyState < 3,
      cached,
    };
  }

  function apply(cmd) {
    if (typeof cmd.seekTo === 'number' && isFinite(cmd.seekTo)) {
      const max = video.duration && isFinite(video.duration) ? video.duration - 0.1 : cmd.seekTo;
      video.currentTime = Math.max(0, Math.min(cmd.seekTo, max));
    }
    if (Math.abs(video.playbackRate - cmd.speed) > 0.001) video.playbackRate = cmd.speed;
    if (cmd.pause && !video.paused) video.pause();
    if (!cmd.pause && video.paused) {
      video.play().then(
        () => ($('tap-start').hidden = true),
        () => ($('tap-start').hidden = false), // the phone wants a tap before playing sound
      );
    }
  }

  function tick() {
    const pb = state.room && state.room.playback;
    if (!state.watching || !pb) return;
    const now = serverNow();
    if (isScreen()) {
      // A live picture: nothing to keep in step, it already shows what the host's player shows.
      startPlayer();
      if (video.paused && video.srcObject) {
        video.play().then(
          () => ($('tap-start').hidden = true),
          () => ($('tap-start').hidden = false),
        );
      }
      // The host's player shares the movie's length, so phones can jump around too.
      const length = Number(state.room.length) || 0;
      $('screen-watch').classList.toggle('no-length', !length);
      const at = Math.max(0, expectedPosition(pb, now));
      return renderWatch(pb, now, { position: length ? Math.min(at, length) : at, duration: length });
    }
    const local = localState();
    if (video.readyState === 0) return renderWatch(pb, now, local); // still loading
    let cmd = correction(pb, now, local);
    if (local.duration && expectedPosition(pb, now) >= local.duration - 0.3) cmd = { pause: true, speed: 1, seekTo: null, drift: 0 };
    const newAction = pb.seq !== lastSeq;
    lastSeq = pb.seq;
    const streaming = !isHost();
    const starving = streaming && (local.buffering || (cmd.drift > 0.4 && local.cached < 1.5));
    if (starving && pb.playing && !newAction) cmd = { ...cmd, seekTo: null, speed: 1 };
    if (Date.now() < seekCooldownUntil) cmd = { ...cmd, seekTo: null, speed: 1 };
    else if (cmd.seekTo != null) seekCooldownUntil = Date.now() + 1500;
    apply(cmd);

    // If this phone runs out of movie, pause the room; resume once 10 seconds are ready.
    if (streaming && pb.playing && isRunning(pb, now)) {
      starvingTicks = starving ? starvingTicks + 1 : Math.max(0, starvingTicks - 1);
      if (starvingTicks >= 6) {
        starvingTicks = 0;
        send({ t: 'control', action: 'pause', position: expectedPosition(pb, now), reason: 'buffering' });
      }
    } else if (streaming && !pb.playing && pb.reason === 'buffering' && pb.by === state.me) {
      const ahead = state.transfer ? state.transfer.aheadSeconds(local.position, local.duration) : 0;
      if (Math.max(local.cached, ahead) >= 10) send({ t: 'control', action: 'play', position: pb.position });
    }
    if (Date.now() - lastDriftSent > 2000) {
      lastDriftSent = Date.now();
      send({ t: 'sync', drift: cmd.drift });
    }
    state.drifts[state.me] = { drift: cmd.drift, at: Date.now() };
    renderWatch(pb, now, local);
  }

  function onPlayback(msg) {
    if (!state.room) return;
    const previous = state.room.playback;
    state.room.playback = msg.playback;
    seekCooldownUntil = 0;
    if (!msg.playback) {
      if (state.watching) show('lobby');
      if (previous) toast('The host ended the movie.');
      render();
      return;
    }
    const pb = msg.playback;
    const who = state.room.members.find((m) => m.id === pb.by);
    if (who && pb.by !== state.me) {
      const pos = formatTime(pb.position);
      const text =
        pb.action === 'pause' && pb.reason === 'buffering'
          ? `${who.name} is catching up. Waiting a moment…`
          : pb.action === 'pause'
            ? `${who.name} paused at ${pos}`
            : pb.action === 'play'
              ? `${who.name} pressed play`
              : pb.action === 'seek'
                ? `${who.name} jumped to ${pos}`
                : null;
      if (text) stageToast(text, who);
    }
    render();
    tick();
  }

  // ---------- controls ----------

  function control(action, position) {
    send({ t: 'control', action, position });
  }

  $$('.toggle').forEach((b) =>
    b.addEventListener('click', () => {
      const pb = state.room && state.room.playback;
      if (!pb) return;
      video.play().catch(() => {}); // a tap: let the phone play sound from now on
      if (pb.playing) {
        video.pause();
        control('pause', expectedPosition(pb, serverNow()));
      } else control('play', pb.position);
    }),
  );
  $$('.skip-back').forEach((b) => b.addEventListener('click', () => skip(-10)));
  $$('.skip-fwd').forEach((b) => b.addEventListener('click', () => skip(10)));
  function skip(by) {
    const pb = state.room && state.room.playback;
    if (pb) control('seek', Math.max(0, expectedPosition(pb, serverNow()) + by));
  }

  let dragging = null;
  // Live stream: the length the host's player shared; otherwise the video's own.
  const scrubLength = () => (isScreen() ? Number(state.room && state.room.length) || 0 : localState().duration || 0);
  for (const scrub of $$('.scrub')) {
    const pos = (e) => {
      const r = scrub.getBoundingClientRect();
      return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * scrubLength();
    };
    scrub.addEventListener('pointerdown', (e) => {
      if (!scrubLength()) return;
      scrub.setPointerCapture(e.pointerId);
      dragging = pos(e);
      renderTimes(dragging, scrubLength());
    });
    scrub.addEventListener('pointermove', (e) => {
      if (dragging == null) return;
      dragging = pos(e);
      renderTimes(dragging, scrubLength());
    });
    scrub.addEventListener('pointerup', () => {
      if (dragging == null) return;
      control('seek', dragging);
      dragging = null;
    });
  }

  // Sideways = full-screen layout. The full-screen button also turns Android phones sideways.
  const landscapeQuery = matchMedia('(orientation: landscape)');
  function setLandscape() {
    $('screen-watch').classList.toggle('landscape', landscapeQuery.matches || !!document.fullscreenElement);
    nudgeIdle();
  }
  landscapeQuery.addEventListener('change', setLandscape);
  document.addEventListener('fullscreenchange', setLandscape);
  $$('.fullscreen').forEach((b) =>
    b.addEventListener('click', async () => {
      if (document.fullscreenElement) return document.exitFullscreen();
      const el = $('screen-watch');
      if (el.requestFullscreen) {
        try {
          await el.requestFullscreen({ navigationUI: 'hide' });
          await screen.orientation.lock('landscape').catch(() => {});
        } catch {}
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen(); // iPhone: the system's full-screen player
      }
    }),
  );

  // Sideways: controls hide after a few seconds; a tap brings them back.
  let idleTimer;
  function nudgeIdle() {
    const w = $('screen-watch');
    w.classList.remove('idle');
    clearTimeout(idleTimer);
    const pb = state.room && state.room.playback;
    if (pb && pb.playing && !w.classList.contains('drawer')) idleTimer = setTimeout(() => w.classList.add('idle'), 3000);
  }
  $('stage').addEventListener('click', (e) => {
    if (e.target === video || e.target.classList.contains('stage-controls')) {
      const w = $('screen-watch');
      if (w.classList.contains('idle')) nudgeIdle();
      else if (w.classList.contains('landscape')) w.classList.add('idle');
    } else nudgeIdle();
  });

  $$('.chat-open').forEach((b) =>
    b.addEventListener('click', () => {
      const w = $('screen-watch');
      w.classList.toggle('drawer');
      $$('.unread').forEach((u) => (u.hidden = true));
      seenChat = state.chat.length;
      nudgeIdle();
    }),
  );

  // ---------- chat ----------

  let seenChat = 0;
  $('chat-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('chat-input').value.trim();
    if (text) send({ t: 'chat', text });
    $('chat-input').value = '';
  });

  function renderChat(isNew) {
    const box = $('messages');
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
    const items = state.chat.map((c) => {
      const div = document.createElement('div');
      div.className = 'msg';
      const name = document.createElement('span');
      name.className = 'name';
      name.style.color = c.color;
      name.textContent = c.name;
      div.append(name, document.createTextNode(c.text));
      return div;
    });
    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      empty.textContent = 'No messages yet. Say hi!';
      items.push(empty);
    }
    box.replaceChildren(...items);
    if (atBottom || !isNew) box.scrollTop = box.scrollHeight;
    const w = $('screen-watch');
    const chatVisible = state.watching && (!w.classList.contains('landscape') || w.classList.contains('drawer'));
    if (isNew && !chatVisible && state.chat.length > seenChat) {
      const latest = state.chat[state.chat.length - 1];
      $$('.unread').forEach((u) => (u.hidden = false));
      if (latest.from !== state.me) stageToast(`${latest.name}: ${latest.text}`, latest);
    } else if (chatVisible) seenChat = state.chat.length;
  }

  // ---------- rendering ----------

  let renderQueued = false;
  function renderThrottled() {
    if (renderQueued) return;
    renderQueued = true;
    setTimeout(() => {
      renderQueued = false;
      render();
    }, 300);
  }

  function memberEl(m) {
    const li = document.createElement('li');
    li.className = 'member';
    const mine = m.id === state.me && state.copy;
    const progress = mine ? state.copy.pct || 0 : m.progress;
    const ready = m.id === state.room.hostId || m.ready || progress >= 100 || (mine && state.copy.ready);
    li.innerHTML = `
      <div class="ring"><svg viewBox="0 0 64 64" aria-hidden="true"><circle class="track" cx="32" cy="32" r="29"></circle>${
        ready ? '<circle class="done" cx="32" cy="32" r="29"></circle>' : progress > 0 ? `<circle class="bar" cx="32" cy="32" r="29" stroke-dasharray="${(RING * Math.min(progress, 100)) / 100} ${RING}"></circle>` : ''
      }</svg></div>
      <div class="member-name"></div><div class="member-status"></div>`;
    li.querySelector('.ring').append(avatarEl(m));
    li.querySelector('.member-name').textContent = m.id === state.me ? 'You' : m.name;
    const st = li.querySelector('.member-status');
    st.textContent = m.id === state.room.hostId ? 'Host' : m.away ? 'Away' : ready ? 'Ready' : m.device === 'phone' ? 'Buffering' : `${Math.floor(progress)}%`;
    st.classList.toggle('ready', !!ready && !m.away);
    return li;
  }

  function render() {
    const room = state.room;
    if (!room) return;
    $('room-code').textContent = room.code;
    const title = prettyTitle(room.movie.name);
    $('lobby-title').textContent = title;
    $('watch-title').textContent = title;
    $('watch-title-l').textContent = title;
    const how = isScreen()
      ? `Live from the host's PC · ${room.movie.quality === '1080p' ? '1080p' : 'Original quality'}`
      : room.hd && !isHost() ? 'Streaming in 1080p' : 'Original quality';
    $('lobby-meta').textContent = `${formatBytes(room.movie.size)} · ${how}`;
    $('members').replaceChildren(...room.members.map(memberEl));

    const started = !!room.playback;
    const waiting = room.members.filter((m) => !(m.id === room.hostId || m.ready || m.progress >= 100)).length;
    const copy = state.copy;
    let status = '';
    let sub = '';
    const play = $('play');
    play.hidden = true;
    if (state.reconnecting) status = 'Connection lost. Reconnecting…';
    else if (copy && copy.error) status = copy.error;
    else if (copy && copy.unplayable) {
      status = 'Waiting for a phone-friendly version…';
      sub = room.members.find((m) => m.id === room.hostId)?.device === 'phone'
        ? "Phones can't play this file type. A friend on a PC can still watch."
        : "The host's PC is making a 1080p version for phones.";
    } else if (isHost()) {
      if (started) {
        status = 'The movie is on.';
        play.hidden = false;
        play.textContent = 'Back to the movie';
      } else if (room.members.length < 2) {
        status = 'Send your friends the room link, or watch on your own.';
        sub = 'Tap the room code to share it. Keep CircleWatch open on this phone: friends get the movie from it.';
        play.hidden = false;
        play.textContent = 'Play';
      } else if (waiting) {
        status = `Waiting for ${waiting} ${waiting === 1 ? 'friend' : 'friends'} to get ready…`;
        const stuck = room.members.filter((m) => {
          if (m.id === state.me || m.ready) return false;
          const link = state.transfer ? state.transfer.linkTo(m.id) : { state: 'waiting', seconds: 0 };
          return link.state === 'failed' || (link.state !== 'connected' && link.seconds > 20);
        });
        sub = stuck.length
          ? `Can't connect to ${stuck.map((m) => m.name).join(', ')}. Your networks may block direct connections: try the same Wi-Fi.`
          : 'Keep CircleWatch open on this phone: friends get the movie from it.';
      }
      else {
        status = 'Everyone is ready.';
        play.hidden = false;
        play.textContent = 'Play for everyone';
      }
    } else if (isScreen()) {
      const host = room.members.find((m) => m.id === room.hostId);
      const linked = state.screen && state.screen.state === 'connected';
      status = started ? 'The movie is on.' : linked ? 'Ready.' : `Connecting to ${host ? host.name : 'the host'}…`;
      sub = started ? '' : 'You watch the host’s player live. It starts when the host presses play.';
      if (started) {
        play.hidden = false;
        play.textContent = 'Watch now';
      }
    } else if (copy && !copy.ready) {
      const host = room.members.find((m) => m.id === room.hostId);
      const hostName = host ? `${host.name}'s ${host.device === 'phone' ? 'phone' : 'PC'}` : 'the host';
      const link = state.transfer ? state.transfer.linkTo(room.hostId) : { state: 'waiting', seconds: 0 };
      if (link.state === 'connected') {
        status = 'Getting the first few seconds ready…';
        sub = `${copy.bytesPerSec ? `${formatBytes(copy.bytesPerSec)}/s from ${hostName}` : `Connected to ${hostName}`}${link.relayed ? ' (through the relay)' : ''}`;
      } else if (link.state === 'failed' || link.seconds > 20) {
        status = `Can't connect to ${hostName}.`;
        sub = state.relay
          ? 'Check that both devices have working internet, then rejoin.'
          : 'Your networks block a direct connection between the two devices. Try both on the same Wi-Fi, or one on Wi-Fi and the other on mobile data, then rejoin.';
        if (host && host.away) sub = `${host.name} seems to have left or locked their screen. The host must keep CircleWatch open.`;
      } else {
        status = `Connecting to ${hostName}…`;
        sub = host && host.away ? `${host.name}'s screen may be locked: the host must keep CircleWatch open.` : '';
      }
    } else if (started) {
      status = 'The movie is on.';
      play.hidden = false;
      play.textContent = 'Watch now';
    } else {
      status = 'Ready.';
      sub = 'The movie starts for everyone when the host presses play.';
    }
    $('lobby-status').textContent = status;
    $('lobby-sub').textContent = sub;

    // People row under the video.
    $('avatars').replaceChildren(...room.members.map(avatarEl));
    $('people-names').textContent = room.members.map((m) => (m.id === state.me ? 'you' : m.name)).join(', ');
  }

  function renderTimes(pos, duration) {
    const pct = duration ? Math.min(100, (pos / duration) * 100) : 0;
    $$('.fill').forEach((f) => (f.style.width = `${pct}%`));
    $$('.knob').forEach((k) => (k.style.left = `${pct}%`));
    $$('.t-now').forEach((t) => (t.textContent = formatTime(pos)));
    $$('.t-total').forEach((t) => (t.textContent = formatTime(duration)));
  }

  const PLAY_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><path class="fill-shape" d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/></svg>';
  const PAUSE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true"><rect class="fill-shape" x="6" y="4" width="4" height="16" rx="1"/><rect class="fill-shape" x="14" y="4" width="4" height="16" rx="1"/></svg>';
  let lastIcon = null;

  function renderWatch(pb, now, local) {
    const duration = local.duration || (state.room.hd && state.room.hd.duration) || 0;
    renderTimes(dragging != null ? dragging : local.position, duration);
    if (lastIcon !== pb.playing) {
      lastIcon = pb.playing;
      $$('.toggle').forEach((b) => {
        b.innerHTML = pb.playing ? PAUSE_ICON : PLAY_ICON;
        b.setAttribute('aria-label', pb.playing ? 'Pause for everyone' : 'Play for everyone');
      });
      nudgeIdle();
    }
    const cd = pb.playing && now < pb.at && pb.action === 'start' ? Math.ceil((pb.at - now) / 1000) : null;
    $('countdown').hidden = cd == null;
    if (cd != null) $('countdown').textContent = String(cd);
    const members = state.room.members;
    const inSync = members.filter((m) => {
      const d = state.drifts[m.id];
      return d && Date.now() - d.at < 5000 && Math.abs(d.drift) < 0.3;
    }).length;
    $$('.sync-badge').forEach((b) => {
      b.classList.toggle('ok', inSync === members.length);
      b.classList.toggle('warn', inSync < members.length);
    });
    $$('.sync-text').forEach((t) => (t.textContent = !state.ws ? 'Reconnecting…' : inSync === members.length ? `All ${members.length} in sync` : `${inSync} of ${members.length} in sync`));
  }

  // ---------- screens ----------

  $('join-code').addEventListener('input', (e) => {
    const raw = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    e.target.value = raw.length > 3 ? `${raw.slice(0, 3)}-${raw.slice(3)}` : raw;
  });
  $('my-name').addEventListener('change', () => {
    try {
      localStorage.setItem('name', $('my-name').value.trim());
    } catch {}
  });

  $('join-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    $('join-error').textContent = '';
    const code = $('join-code').value.trim();
    if (!code) return ($('join-error').textContent = 'Type the room code your friend sent you.');
    try {
      await connect();
      send({ t: 'join', code, name: myName(), device: 'phone', caps: ['screen'] });
    } catch (err) {
      $('join-error').textContent = err.message;
    }
  });

  $('go-host').addEventListener('click', () => {
    $('host-error').textContent = '';
    show('host');
  });

  $('host-file').addEventListener('change', (e) => {
    const file = e.target.files[0];
    $('host-error').textContent = '';
    if (!file) return;
    if (!VIDEO_EXT.includes(ext(file.name))) {
      $('host-error').textContent = 'Only video files can be shared.';
      return;
    }
    state.hostFile = file;
    $('host-file-name').textContent = file.name;
    $('host-file-meta').textContent = `${formatBytes(file.size)} · tap to choose another`;
    $('open-room').disabled = false;
  });

  $('open-room').addEventListener('click', async () => {
    if (!state.hostFile) return;
    try {
      await connect();
      const f = state.hostFile;
      send({ t: 'create', name: myName(), device: 'phone', movie: { name: f.name, size: f.size, mode: 'stream', quality: 'original' } });
    } catch (err) {
      $('host-error').textContent = err.message;
    }
  });

  $$('.back').forEach((b) =>
    b.addEventListener('click', () => {
      if (!state.room) return show('join');
      if (isHost() && !confirm('Leave and close the room for everyone?')) return;
      leaveRoom();
    }),
  );
  $$('.leave').forEach((b) =>
    b.addEventListener('click', () => {
      if (isHost() && !confirm('Leave and close the room for everyone?')) return;
      leaveRoom();
    }),
  );

  $('share-code').addEventListener('click', async () => {
    const url = `${location.origin}/join/${state.room.code}`;
    try {
      if (navigator.share) await navigator.share({ title: 'CircleWatch', text: `Join my movie night! Room ${state.room.code}`, url });
      else {
        await navigator.clipboard.writeText(url);
        toast('Link copied. Send it to your friends.');
      }
    } catch {}
  });

  $('play').addEventListener('click', () => {
    if (!state.room) return;
    if (isHost() && !state.room.playback) send({ t: 'control', action: 'start' });
    watch();
  });

  // Start: code from a /join/ABC-123 link, saved name.
  const fromLink = /^\/join\/([A-Za-z0-9-]{6,7})$/.exec(location.pathname);
  if (fromLink) $('join-code').value = fromLink[1].toUpperCase();
  try {
    $('my-name').value = localStorage.getItem('name') || '';
  } catch {}
  show('join');
  connect().catch(() => {}); // wake the server early

  // For automated tests.
  window.__cw = { state, video, get hls() { return hls; } };
})();
