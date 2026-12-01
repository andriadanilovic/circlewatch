// Runs mpv (the video player) and talks to it over its JSON IPC channel.
// mpv only draws the video; all controls are CircleWatch's own.

const { spawn } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

/** Where to find mpv: env override, bundled copy, development copy, then the system PATH. */
function findMpv() {
  const exe = process.platform === 'win32' ? 'mpv.exe' : 'mpv';
  const candidates = [
    process.env.CIRCLEWATCH_MPV,
    process.resourcesPath && path.join(process.resourcesPath, 'mpv', exe),
    path.join(__dirname, '..', 'vendor', 'mpv', exe),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return exe; // rely on PATH
}

/**
 * CircleWatch's own controls for mpv's window (replaces mpv's stock control bar). mpv runs as a
 * separate program, so in the installed app the script must sit outside app.asar
 * (extraResources → resources/mpv-ui).
 */
function findUiScript() {
  const name = 'circlewatch-ui.lua';
  const candidates = [
    process.resourcesPath && path.join(process.resourcesPath, 'mpv-ui', name),
    !__dirname.includes('.asar') && path.join(__dirname, 'mpv-ui', name),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return null;
}

function ipcPath() {
  const id = `circlewatch-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  return process.platform === 'win32' ? `\\\\.\\pipe\\${id}` : path.join(os.tmpdir(), `${id}.sock`);
}

class Mpv extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.sock = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = '';
  }

  /**
   * @param {object} opts
   * @param {string|number} [opts.wid]  native window to draw into
   * @param {string[]} [opts.extraArgs]
   */
  /**
   * @param {object} opts
   * @param {string} [opts.wid]  draw into this window (CircleWatch's controls float on top)
   * @param {{title:string, geometry:string}} [opts.ownWindow]  instead: mpv's own normal window,
   *        with mpv's own controls (the "separate player window" mode)
   */
  async start({ wid, ownWindow, logFile, extraArgs = [] } = {}) {
    const socketPath = ipcPath();
    const uiScript = ownWindow && process.env.CIRCLEWATCH_MPV_STOCK_UI !== '1' ? findUiScript() : null;
    const inputArgs = ownWindow
      ? [
          `--title=${ownWindow.title}`,
          `--geometry=${ownWindow.geometry}`,
          '--osd-level=1',
          ...(uiScript
            ? [
                // Our control bar instead of mpv's stock one (falls back to mpv's if the file is missing).
                '--osc=no',
                `--script=${uiScript}`,
                '--osd-bar=no',
                '--osd-on-seek=no',
                // mpv's own short messages (e.g. volume from the keyboard), in CircleWatch's style.
                '--osd-font=Segoe UI',
                '--osd-font-size=30',
                '--osd-color=#E6E6EA',
                '--osd-border-color=#99000000',
                '--osd-border-size=1.5',
                '--osd-shadow-offset=0',
                '--osd-margin-x=28',
                '--osd-margin-y=24',
              ]
            : []),
        ]
      : [
          // Our overlay handles all mouse and keyboard input.
          '--no-osc',
          '--osd-level=0',
          '--input-default-bindings=no',
          '--input-vo-keyboard=no',
          '--input-cursor=no',
          '--cursor-autohide=no',
        ];
    const args = [
      '--idle=yes',
      '--keep-open=yes',
      '--pause',
      '--force-window=yes',
      `--input-ipc-server=${socketPath}`,
      ...inputArgs,
      '--no-terminal',
      ...((process.env.CIRCLEWATCH_MPV_LOG || logFile) ? [`--log-file=${process.env.CIRCLEWATCH_MPV_LOG || logFile}`] : []),
      // Quality: hardware decoding where safe, precise seeks, pitch-correct speed changes.
      '--hwdec=auto-safe',
      '--hr-seek=yes',
      '--audio-pitch-correction=yes',
      // Streaming: read well ahead, so the sharing engine knows what to fetch next.
      '--cache=yes',
      '--demuxer-readahead-secs=30',
      '--demuxer-max-bytes=512MiB',
      '--cache-pause-wait=3',
      ...(wid !== undefined ? [`--wid=${wid}`] : []),
      ...extraArgs,
    ];
    // Not windowsHide: on Windows that flag hides the first window the program shows, which for
    // mpv is the video itself (that was the "sound but black picture" bug). mpv.exe is a
    // windowed program, so there's no console window to hide anyway.
    this.proc = spawn(findMpv(), args, { stdio: 'ignore', windowsHide: process.env.CIRCLEWATCH_MPV_HIDE === '1' /* diagnostics: the old behaviour */ });
    this.proc.on('exit', (code) => {
      this.proc = null;
      this.emit('exit', code);
    });
    const spawnError = new Promise((_, reject) => this.proc.once('error', reject));
    await Promise.race([this.connect(socketPath), spawnError]);
  }

  async connect(socketPath) {
    for (let i = 0; i < 100; i++) {
      try {
        this.sock = await new Promise((resolve, reject) => {
          const s = net.connect(socketPath, () => resolve(s));
          s.once('error', reject);
        });
        break;
      } catch {
        if (!this.proc) throw new Error('mpv exited before it was ready');
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    if (!this.sock) throw new Error('Could not connect to mpv');
    this.sock.setEncoding('utf8');
    this.sock.on('data', (chunk) => this.onData(chunk));
    this.sock.on('close', () => {
      for (const { reject } of this.pending.values()) reject(new Error('mpv closed'));
      this.pending.clear();
      this.sock = null;
    });
  }

  onData(chunk) {
    this.buffer += chunk;
    let nl;
    while ((nl = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.request_id && this.pending.has(msg.request_id)) {
        const { resolve, reject } = this.pending.get(msg.request_id);
        this.pending.delete(msg.request_id);
        if (msg.error === 'success') resolve(msg.data);
        else reject(new Error(`mpv: ${msg.error}`));
      } else if (msg.event === 'property-change') {
        this.emit('property', msg.name, msg.data);
      } else if (msg.event) {
        this.emit('event', msg.event, msg);
      }
    }
  }

  command(...args) {
    if (!this.sock) return Promise.reject(new Error('mpv is not running'));
    const request_id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(request_id, { resolve, reject });
      this.sock.write(`${JSON.stringify({ command: args, request_id })}\n`);
    });
  }

  get(prop) {
    return this.command('get_property', prop);
  }

  set(prop, value) {
    return this.command('set_property', prop, value);
  }

  observe(prop) {
    return this.command('observe_property', this.nextId, prop);
  }

  async quit() {
    if (!this.proc) return;
    const proc = this.proc;
    try {
      await Promise.race([this.command('quit'), new Promise((r) => setTimeout(r, 500))]);
    } catch {}
    setTimeout(() => proc.kill(), 1000);
  }
}

module.exports = { Mpv, findMpv };
