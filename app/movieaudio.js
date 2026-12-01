// The movie's own sound for screen sharing (Windows): runs movie-audio.exe on the player's
// process, so only the movie is heard by friends, not voice chat or other sounds on this PC.
// Raw PCM (16-bit, 48 kHz, stereo) is passed to the main screen in small chunks.

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const CHUNK = 48000 * 4 * 0.02; // 20 ms of audio

function findHelper() {
  if (process.platform !== 'win32') return null;
  const candidates = [
    process.env.CIRCLEWATCH_MOVIE_AUDIO,
    process.resourcesPath && path.join(process.resourcesPath, 'movie-audio', 'movie-audio.exe'),
    path.join(__dirname, '..', 'vendor', 'movie-audio', 'movie-audio.exe'),
  ].filter(Boolean);
  return candidates.find((c) => fs.existsSync(c)) || null;
}

class MovieAudio {
  constructor(send) {
    this.send = send; // (chunk: Buffer) => void
    this.proc = null;
  }

  get available() {
    return !!findHelper();
  }

  /** Start capturing a process's sound. Resolves true once audio flows, false if it can't. */
  start(pid) {
    this.stop();
    const exe = findHelper();
    if (!exe || !pid) return Promise.resolve(false);
    return new Promise((resolve) => {
      const proc = spawn(exe, [String(pid)], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      this.proc = proc;
      let settled = false;
      const settle = (ok) => {
        if (!settled) {
          settled = true;
          resolve(ok);
        }
      };
      let pending = Buffer.alloc(0);
      proc.stdout.on('data', (data) => {
        settle(true);
        pending = pending.length ? Buffer.concat([pending, data]) : data;
        while (pending.length >= CHUNK) {
          this.send(pending.subarray(0, CHUNK));
          pending = pending.subarray(CHUNK);
        }
      });
      let errors = '';
      proc.stderr.on('data', (d) => (errors += d));
      proc.on('error', () => settle(false));
      proc.on('exit', (code) => {
        if (this.proc === proc) this.proc = null;
        if (code) console.error(`movie-audio exited ${code}: ${errors.trim()}`);
        settle(false);
      });
      setTimeout(() => settle(false), 3000);
    });
  }

  stop() {
    if (this.proc) this.proc.kill();
    this.proc = null;
  }
}

module.exports = { MovieAudio };
