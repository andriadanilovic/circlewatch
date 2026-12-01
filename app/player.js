// The playing screen: mpv shows the movie in its own window with CircleWatch's controls
// (app/mpv-ui/circlewatch-ui.lua). mpv drawing into its own window is the one way the picture
// shows on every PC: drawing into an Electron window stayed black on some graphics cards.
//
// Two ways to show it (the lobby's "separate player window" setting):
// - 'embedded' (default): the player takes the app window's place, same position and size, and
//   the app window steps aside until the movie closes. Chat works from the player itself.
// - 'window': the player opens as a second window; the app window stays open next to it.
//
// Pauses, jumps and chat made in the player are passed to the room, so they apply to everyone.

const { app } = require('electron');
const fs = require('node:fs');
const path = require('node:path');
const { Mpv } = require('./mpv');

const STATE_PUSH_MS = 250;
const PLAYER_TITLE = 'CircleWatch Player'; // found by this name for screen sharing

class Player {
  constructor(mainWin, { mode = 'embedded' } = {}) {
    this.mainWin = mainWin;
    this.mode = mode === 'window' ? 'window' : 'embedded';
    this.expectPause = null; // what we last told mpv (to tell our changes from the person's)
    this.ourSeeks = 0;
    this.userSeek = false;
    this.mpv = null;
    this.hidMain = false;
    // buffering: waiting for more of the movie to arrive (streaming); cached: seconds ready ahead
    this.state = { position: 0, paused: true, speed: 1, duration: 0, eof: false, volume: 100, muted: false, buffering: false, cached: 0 };
    this.pushTimer = null;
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
    this.lastChatId = null;
    const mpv = new Mpv();
    this.mpv = mpv;
    mpv.on('property', (name, value) => this.onProperty(name, value));
    mpv.on('event', (name) => this.onEvent(name));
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
    const main = this.mainWin;
    const b = main.isDestroyed() ? { width: 1200, height: 760, x: 100, y: 100 } : main.getNormalBounds();
    const maximized = !main.isDestroyed() && main.isMaximized();
    await mpv.start({
      ownWindow: { title: PLAYER_TITLE, geometry: `${b.width}x${b.height}+${b.x}+${b.y}`, maximized },
      logFile,
      extraArgs,
    });
    for (const prop of ['time-pos', 'pause', 'speed', 'duration', 'eof-reached', 'volume', 'mute', 'paused-for-cache', 'demuxer-cache-duration', 'user-data/circlewatch/chat']) {
      await mpv.observe(prop);
    }
    await mpv.command('loadfile', filePath);
    // In the app window's place: step the app window aside until the movie closes.
    if (this.mode === 'embedded' && !main.isDestroyed()) {
      this.hidMain = true;
      setTimeout(() => this.mpv === mpv && !main.isDestroyed() && main.hide(), 350);
    }
    this.pushTimer = setInterval(() => this.pushState(), STATE_PUSH_MS);
  }

  onProperty(name, value) {
    const s = this.state;
    if (name === 'time-pos' && typeof value === 'number') s.position = value;
    else if (name === 'pause') {
      s.paused = !!value;
      // The person pressed pause/play in the player.
      if (this.expectPause !== null && s.paused !== this.expectPause) {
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
    else if (name === 'user-data/circlewatch/chat' && typeof value === 'string') this.onPlayerChat(value);
  }

  /** A chat message typed in the player (circlewatch-ui.lua): "<id>\n<text>". */
  onPlayerChat(value) {
    const nl = value.indexOf('\n');
    if (nl < 0) return;
    const id = value.slice(0, nl);
    if (id === this.lastChatId) return;
    this.lastChatId = id;
    const text = value.slice(nl + 1).trim();
    if (text) this.toMain({ type: 'chat', text });
  }

  /** A jump made in the player is shared with the room. */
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
    if (!this.mainWin.isDestroyed()) this.mainWin.webContents.send('player-state', this.state);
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

  /** Which window shows the movie, for screen sharing: mpv's own, found by its title. */
  captureTarget() {
    if (!this.mpv) return null;
    return { title: PLAYER_TITLE, bounds: this.mainWin.isDestroyed() ? null : this.mainWin.getBounds() };
  }

  /** Switch between the two ways of showing the movie (takes effect by reopening the player). */
  setMode(mode) {
    this.mode = mode === 'window' ? 'window' : 'embedded';
  }

  toggleFullScreen(force) {
    if (this.mpv) return this.mpv.set('fullscreen', typeof force === 'boolean' ? force : true).catch(() => {});
  }

  /** The room's state for CircleWatch's controls inside the player (circlewatch-ui.lua). */
  sendToOverlay(channel, data) {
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
    const mpv = this.mpv;
    this.mpv = null;
    if (mpv) await mpv.quit();
    if (!this.mainWin.isDestroyed()) {
      if (this.hidMain || !this.mainWin.isVisible()) this.mainWin.show();
      this.hidMain = false;
      this.mainWin.webContents.send('player-closed');
    }
  }
}

module.exports = { Player };
