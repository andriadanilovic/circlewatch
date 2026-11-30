// 1080p streaming: the host's PC converts the movie to 1080p with ffmpeg, in 4-second
// chunks ("segments"), while friends are already watching. The graphics card does the work
// when it can (NVIDIA, Intel, AMD, Apple); otherwise the processor does.

const { spawn, execFile } = require('node:child_process');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const SEGMENT_SECONDS = 4;

function findFfmpeg() {
  const exe = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const candidates = [
    process.env.CIRCLEWATCH_FFMPEG,
    process.resourcesPath && path.join(process.resourcesPath, 'ffmpeg', exe),
    path.join(__dirname, '..', 'vendor', 'ffmpeg', exe),
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return exe;
}

function run(args, timeoutMs = 15000) {
  return new Promise((resolve) => {
    execFile(findFfmpeg(), args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) =>
      resolve({ ok: !err, out: `${stdout}${stderr}` }),
    );
  });
}

/** Length, picture height and HDR of a movie, read from ffmpeg's description of it. */
async function probe(file) {
  const { out } = await run(['-hide_banner', '-i', file]);
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out);
  if (!d) throw new Error("Couldn't read the movie's length");
  const duration = Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]);
  const video = /Stream #\S+.*Video: .*?(\d{3,5})x(\d{3,5})/.exec(out);
  return {
    duration,
    height: video ? Number(video[2]) : 0,
    hdr: /smpte2084|arib-std-b67|bt2020/.test(out),
  };
}

const ENCODERS = [
  { name: 'h264_nvenc', label: 'NVIDIA graphics', args: ['-preset', 'p4'] },
  { name: 'h264_qsv', label: 'Intel graphics', args: ['-preset', 'medium'] },
  { name: 'h264_amf', label: 'AMD graphics', args: ['-quality', 'balanced'] },
  { name: 'h264_videotoolbox', label: 'Apple graphics', args: [] },
  { name: 'libx264', label: 'processor', args: ['-preset', 'veryfast'] },
];

let encoderCache = null;
/** The fastest encoder that actually works on this PC (tried with a tiny test video). */
async function pickEncoder() {
  if (encoderCache) return encoderCache;
  const forced = process.env.CIRCLEWATCH_ENCODER;
  for (const enc of ENCODERS) {
    if (forced && enc.name !== forced) continue;
    const { ok } = await run(['-hide_banner', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=24', '-t', '0.5', '-c:v', enc.name, ...enc.args, '-f', 'null', '-'], 20000);
    if (ok) return (encoderCache = enc);
  }
  throw new Error("This PC can't convert video (ffmpeg is missing).");
}

class Transcoder extends EventEmitter {
  constructor() {
    super();
    this.proc = null;
    this.dir = null;
    this.segments = []; // [{ i, len, dur, hash }]
    this.done = false;
    this.speed = 0;
    this.converted = 0; // seconds of movie converted so far
  }

  /** Start converting. Resolves with the movie's info once ffmpeg is running. */
  async start(file, workDir) {
    await this.stop();
    const info = await probe(file);
    const enc = await pickEncoder();
    this.dir = workDir;
    await fsp.rm(workDir, { recursive: true, force: true });
    await fsp.mkdir(workDir, { recursive: true });
    this.segments = [];
    this.done = false;

    const scale = info.height > 1080 ? 'scale=-2:1080' : 'scale=trunc(iw/2)*2:trunc(ih/2)*2';
    // HDR (4K HDR movies): convert the colours to normal (SDR) so they don't look washed out.
    const tonemap = info.hdr
      ? ',zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv'
      : '';
    const args = [
      '-hide_banner',
      '-nostdin',
      '-hwaccel', 'auto',
      '-i', file,
      '-map', '0:v:0',
      '-map', '0:a:0?',
      '-vf', `${scale}${tonemap},format=yuv420p`,
      '-c:v', enc.name,
      ...enc.args,
      '-b:v', '8M',
      '-maxrate', '10M',
      '-bufsize', '16M',
      // A keyframe exactly every 4 seconds, so every chunk is exactly 4 seconds long.
      '-force_key_frames', `expr:gte(t,n_forced*${SEGMENT_SECONDS})`,
      '-c:a', 'aac',
      '-b:a', '192k',
      '-ac', '2',
      '-f', 'hls',
      '-hls_time', String(SEGMENT_SECONDS),
      '-hls_playlist_type', 'event',
      '-hls_flags', 'independent_segments',
      '-hls_segment_filename', path.join(workDir, 'seg%05d.ts'),
      path.join(workDir, 'index.m3u8'),
    ];
    this.proc = spawn(findFfmpeg(), args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
    let tail = '';
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', (chunk) => {
      tail = (tail + chunk).slice(-2000);
      const speed = /speed=\s*([\d.]+)x/.exec(chunk);
      const time = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(chunk);
      if (speed) this.speed = Number(speed[1]);
      if (time) this.converted = Number(time[1]) * 3600 + Number(time[2]) * 60 + Number(time[3]);
      if (speed || time) this.emit('progress', { speed: this.speed, converted: this.converted, duration: info.duration });
    });
    this.proc.on('exit', async (code) => {
      this.proc = null;
      clearInterval(this.poll);
      await this.scan().catch(() => {});
      if (code === 0) {
        this.done = true;
        this.emit('done', this.segments.length);
      } else if (!this.stopping) {
        this.emit('error', `Converting stopped (${tail.trim().split('\n').pop() || `code ${code}`})`);
      }
    });
    // ffmpeg lists a chunk in its playlist once that chunk is complete.
    this.poll = setInterval(() => this.scan().catch(() => {}), 500);
    return { duration: info.duration, segmentSeconds: SEGMENT_SECONDS, encoder: enc.label, hdr: info.hdr };
  }

  async scan() {
    if (!this.dir) return;
    const text = await fsp.readFile(path.join(this.dir, 'index.m3u8'), 'utf8').catch(() => '');
    const lines = text.split('\n');
    let dur = 0;
    let i = 0;
    for (const line of lines) {
      if (line.startsWith('#EXTINF:')) dur = parseFloat(line.slice(8));
      else if (/^seg\d+\.ts$/.test(line.trim())) {
        if (i >= this.segments.length) {
          const data = await fsp.readFile(path.join(this.dir, line.trim()));
          const seg = { i, len: data.length, dur, hash: crypto.createHash('sha256').update(data).digest('hex') };
          this.segments.push(seg);
          this.emit('segment', seg);
        }
        i++;
      }
    }
  }

  async readSegment(i) {
    const seg = this.segments[i];
    if (!seg) throw new Error('That part is not converted yet');
    const data = await fsp.readFile(path.join(this.dir, `seg${String(i).padStart(5, '0')}.ts`));
    return { data, hash: seg.hash };
  }

  async stop() {
    clearInterval(this.poll);
    if (this.proc) {
      this.stopping = true;
      this.proc.kill();
      await new Promise((r) => (this.proc ? this.proc.once('exit', r) : r()));
      this.stopping = false;
    }
  }
}

module.exports = { Transcoder, probe, pickEncoder, findFfmpeg, SEGMENT_SECONDS };
