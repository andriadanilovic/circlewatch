// The playing screen. mpv draws the movie into its own plain "video window" (a window with no
// web page in it: on Windows a web page's drawing layer would sit on top of the video and hide
// it). A see-through "overlay" window floats over the video window with CircleWatch's controls.
// The main window is hidden while the movie plays and comes back afterwards.
//
// "Separate player window" mode (a fallback, chosen in the player or the lobby): mpv shows the
// movie in its own normal window with its own controls, and the main window stays open for chat.
// Pauses and jumps made in mpv's window are passed to the room, so they still apply to everyone.

const { app, BaseWindow, BrowserWindow } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Mpv } = require('./mpv');

const STATE_PUSH_MS = 250;
const PLAYER_TITLE = 'CircleWatch Player'; // mpv's own window (separate-window mode), found by name for screen sharing

function nativeWindowId(win) {
  const handle = win.getNativeWindowHandle();
  // Windows: 64-bit HWND. Linux (X11): 32-bit window id.
  return handle.length >= 8 ? handle.readBigUInt64LE(0).toString() : handle.readUInt32LE(0).toString();
}

class Player {
  constructor(mainWin, { mode = 'embedded' } = {}) {
    this.mainWin = mainWin;
    this.mode = mode; // 'embedded' | 'window'
    this.expectPause = null; // what we last told mpv (to tell our changes from the person's)
    this.ourSeeks = 0;
    this.userSeek = false;
    this.videoWin = null;
    this.mpv = null;
    this.overlay = null;
    // buffering: waiting for more of the movie to arrive (streaming); cached: seconds ready ahead
    this.state = { position: 0, paused: true, speed: 1, duration: 0, eof: false, volume: 100, muted: false, buffering: false, cached: 0 };
    this.pushTimer = null;
    this.follow = () => this.placeOverlay();
  }

  static logPath() {
    return path.join(app.getPath('userData'), 'logs', 'player-log.txt');
  }

  /** The mpv process id (to capture just its sound). */
  get pid() {
    return this.mpv && this.mpv.proc ? this.mpv.proc.pid : null;
  }

  get isOpen() {
    return !!this.mpv;
  }

  async open(filePath) {
    if (this.mpv) await this.close();
    this.expectPause = null;
    this.ourSeeks = 0;
    this.userSeek = false;
    this.lastUiView = null;
    const mpv = new Mpv();
    this.mpv = mpv;
    mpv.on('property', (name, value) => this.onProperty(name, value));
    mpv.on('exit', () => {
      if (this.mpv === mpv) this.close();
    });
    const extraArgs = process.env.CIRCLEWATCH_MPV_ARGS ? process.env.CIRCLEWATCH_MPV_ARGS.split(' ') : [];
    // Keep mpv's log of the latest play (shows the graphics card and any errors).
    const logFile = Player.logPath();
    try {
      fs.mkdirSync(path.dirname(logFile), { recursive: true });
      fs.rmSync(logFile, { force: true });
    } catch {}
    if (this.mode === 'window') {
      const b = this.mainWin.getBounds();
      mpv.on('event', (name) => this.onEvent(name));
      await mpv.start({ ownWindow: { title: PLAYER_TITLE, geometry: `${b.width}x${b.height}+${b.x}+${b.y}` }, logFile, extraArgs });
    } else {
      this.openVideoWindow();
      await mpv.start({ wid: nativeWindowId(this.videoWin), logFile, extraArgs });
    }
    for (const prop of ['time-pos', 'pause', 'speed', 'duration', 'eof-reached', 'volume', 'mute', 'paused-for-cache', 'demuxer-cache-duration']) {
      await mpv.observe(prop);
    }
    await mpv.command('loadfile', filePath);
    if (this.mode !== 'window') this.openOverlay();
    this.pushTimer = setInterval(() => this.pushState(), STATE_PUSH_MS);
  }

  onProperty(name, value) {
    const s = this.state;
    if (name === 'time-pos' && typeof value === 'number') s.position = value;
    else if (name === 'pause') {
      s.paused = !!value;
      // Separate window: the person pressed pause/play in mpv's own controls.
      if (this.mode === 'window' && this.expectPause !== null && s.paused !== this.expectPause) {
        this.expectPause = s.paused;
        this.toMain({ type: 'toggle' });
      }
    }
    else if (name === 'speed' && typeof value === 'number') s.speed = value;
    else if (name === 'duration' && typeof value === 'number') s.duration = value;
    else if (name === 'eof-reached') s.eof = !!value;
    else if (name === 'volume' && typeof value === 'number') s.volume = value;
    else if (name === 'mute') s.muted = !!value;
    else if (name === 'paused-for-cache') s.buffering = !!value;
    else if (name === 'demuxer-cache-duration') s.cached = typeof value === 'number' ? value : 0;
  }

  /** Separate window: a jump made in mpv's own controls is shared with the room. */
  onEvent(name) {
    if (name === 'seek') {
      if (this.ourSeeks > 0) this.ourSeeks--;
      else this.userSeek = true;
    } else if (name === 'playback-restart' && this.userSeek) {
      this.userSeek = false;
      this.mpv
        .get('time-pos')
        .then((pos) => typeof pos === 'number' && this.toMain({ type: 'seek', position: pos }))
        .catch(() => {});
    }
  }

  toMain(action) {
    if (!this.mainWin.isDestroyed()) this.mainWin.webContents.send('player-action', action);
  }

  pushState() {
    for (const win of [this.mainWin, this.overlay]) {
      if (win && !win.isDestroyed()) win.webContents.send('player-state', this.state);
    }
  }

  /** A fresh reading of the position, for the sync engine. */
  async readState() {
    if (!this.mpv) return null;
    try {
      const pos = await this.mpv.get('time-pos');
      if (typeof pos === 'number') this.state.position = pos;
    } catch {
      // Not loaded yet; the last known state is fine.
    }
    return this.state;
  }

  /** Apply a correction from the sync engine: { pause, speed, seekTo }. */
  async apply({ pause, speed, seekTo } = {}) {
    const mpv = this.mpv;
    if (!mpv) return;
    try {
      if (typeof seekTo === 'number' && isFinite(seekTo)) {
        const target = this.state.duration ? Math.min(seekTo, this.state.duration - 0.1) : seekTo;
        this.ourSeeks++;
        await mpv.command('seek', Math.max(0, target), 'absolute+exact');
        this.state.position = Math.max(0, target);
      }
      if (typeof speed === 'number' && Math.abs(speed - this.state.speed) > 0.001) await mpv.set('speed', speed);
      if (typeof pause === 'boolean') this.expectPause = pause;
      if (typeof pause === 'boolean' && pause !== this.state.paused) await mpv.set('pause', pause);
    } catch {
      // mpv may still be loading the file; the next tick retries.
    }
  }

  /** Local-only settings that don't affect the others: volume, mute, subtitles. */
  async local(action, value) {
    const mpv = this.mpv;
    if (!mpv) return null;
    if (action === 'volume') return mpv.set('volume', Math.max(0, Math.min(130, Number(value))));
    if (action === 'mute') return mpv.set('mute', !this.state.muted);
    if (action === 'subtitles') {
      await mpv.command('cycle', 'sub');
      const sid = await mpv.get('sid').catch(() => false);
      if (sid === false || sid === 'no') return 'Subtitles off';
      const title = await mpv.get('current-tracks/sub/title').catch(() => null);
      const lang = await mpv.get('current-tracks/sub/lang').catch(() => null);
      return `Subtitles: ${title || lang || `track ${sid}`}`;
    }
    return null;
  }

  openVideoWindow() {
    const main = this.mainWin;
    const video = new BaseWindow({
      ...main.getBounds(),
      minWidth: 640,
      minHeight: 360,
      title: 'CircleWatch',
      backgroundColor: '#000000',
      autoHideMenuBar: true,
      show: true,
    });
    this.videoWin = video;
    if (main.isMaximized()) video.maximize();
    main.hide();
    // Closing the video window takes you back to the lobby ("Back to the movie" rejoins).
    video.on('closed', () => {
      if (this.videoWin === video) {
        this.videoWin = null;
        this.close();
      }
    });
  }

  /** Which window shows the movie, for screen sharing: the video window, or mpv's own by title. */
  captureTarget() {
    if (!this.mpv) return null;
    if (this.videoWin && !this.videoWin.isDestroyed()) {
      return { hwnd: process.platform === 'win32' ? nativeWindowId(this.videoWin) : null, bounds: this.videoWin.getBounds() };
    }
    return { title: PLAYER_TITLE, bounds: this.mainWin.isDestroyed() ? null : this.mainWin.getBounds() };
  }

  /** Switch between the two ways of showing the movie (takes effect by reopening the player). */
  setMode(mode) {
    this.mode = mode === 'window' ? 'window' : 'embedded';
  }

  toggleFullScreen(force) {
    const video = this.videoWin;
    // Separate window: mpv's own full screen.
    if (!video && this.mpv) return this.mpv.set('fullscreen', typeof force === 'boolean' ? force : true).catch(() => {});
    if (!video) return;
    video.setFullScreen(typeof force === 'boolean' ? force : !video.isFullScreen());
  }

  openOverlay() {
    const main = this.videoWin;
    this.overlay = new BrowserWindow({
      parent: main,
      transparent: true,
      backgroundColor: '#00000000',
      frame: false,
      show: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      webPreferences: {
        preload: path.join(__dirname, 'overlay-preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });
    this.overlay.loadFile(path.join(__dirname, 'renderer', 'overlay.html'));
    this.overlay.once('ready-to-show', () => {
      this.placeOverlay();
      this.overlay.show();
      this.overlay.focus();
    });
    for (const ev of ['move', 'resize', 'enter-full-screen', 'leave-full-screen', 'maximize', 'unmaximize', 'restore']) {
      main.on(ev, this.follow);
    }
  }

  placeOverlay() {
    if (!this.overlay || this.overlay.isDestroyed()) return;
    if (this.videoWin) this.overlay.setBounds(this.videoWin.getContentBounds());
  }

  sendToOverlay(channel, data) {
    if (this.overlay && !this.overlay.isDestroyed()) this.overlay.webContents.send(channel, data);
    if (this.mode === 'window') this.sendToMpvUi(channel, data);
  }

  /** Separate window: the room's state for CircleWatch's controls inside mpv (circlewatch-ui.lua). */
  sendToMpvUi(channel, data) {
    const mpv = this.mpv;
    if (!mpv || !data) return;
    if (channel === 'view') {
      const chat = Array.isArray(data.chat) ? data.chat : [];
      const last = chat[chat.length - 1];
      const compact = JSON.stringify({
        title: data.title || '',
        live: !!data.live,
        connected: data.connected !== false,
        total: data.total || 0,
        inSync: data.inSync || 0,
        countdown: data.countdown == null ? null : data.countdown,
        chatCount: chat.length,
        chatLast: last ? { name: last.name, text: last.text, color: last.color } : null,
      });
      if (compact === this.lastUiView) return; // the app sends this often; only changes go to mpv
      this.lastUiView = compact;
      mpv.command('script-message', 'circlewatch-view', compact).catch(() => {});
    } else if (channel === 'toast') {
      const text = typeof data === 'string' ? data : data.text;
      if (text) mpv.command('script-message', 'circlewatch-toast', String(text)).catch(() => {});
    }
  }

  async close() {
    clearInterval(this.pushTimer);
    this.pushTimer = null;
    if (this.overlay && !this.overlay.isDestroyed()) this.overlay.destroy();
    this.overlay = null;
    const mpv = this.mpv;
    this.mpv = null;
    if (mpv) await mpv.quit();
    const video = this.videoWin;
    this.videoWin = null;
    if (video && !video.isDestroyed()) {
      // Put the main window back where the video window was.
      if (!this.mainWin.isDestroyed() && !video.isFullScreen()) this.mainWin.setBounds(video.getBounds());
      video.destroy();
    }
    if (!this.mainWin.isDestroyed()) {
      this.mainWin.show();
      this.mainWin.webContents.send('player-closed');
    }
  }
}

module.exports = { Player };
