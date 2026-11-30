// Streaming playback for friends: a tiny web server on this PC only (127.0.0.1) that serves
// the movie while it is still arriving. When the player reads a part that hasn't arrived
// yet, the request waits, and the sharing engine is told to fetch that part first.

const http = require('node:http');
const crypto = require('node:crypto');
const { PIECE_SIZE } = require('./fileio');

class StreamServer {
  /**
   * @param {import('./fileio').PieceStore} store
   * @param {(piece:number) => void} onNeed  the player is reading at this piece
   */
  constructor(store, onNeed) {
    this.store = store;
    this.onNeed = onNeed;
    this.token = crypto.randomBytes(12).toString('hex');
    this.lastNeed = -1;
    this.server = http.createServer((req, res) => this.handle(req, res).catch(() => res.destroy()));
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    return this.server.address().port;
  }

  url(name) {
    const { port } = this.server.address();
    return `http://127.0.0.1:${port}/${this.token}/${encodeURIComponent(name)}`;
  }

  need(piece) {
    if (piece !== this.lastNeed) {
      this.lastNeed = piece;
      this.onNeed(piece);
    }
  }

  waitForPiece(piece, req) {
    if (this.store.has(piece)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onPiece = (i) => {
        if (i === piece) finish(true);
      };
      const onClose = () => finish(false);
      const finish = (ok) => {
        this.store.off('piece', onPiece);
        this.store.off('done', onDone);
        req.off('close', onClose);
        resolve(ok);
      };
      const onDone = () => finish(true);
      this.store.on('piece', onPiece);
      this.store.on('done', onDone);
      req.on('close', onClose);
    });
  }

  async handle(req, res) {
    if (!req.url.startsWith(`/${this.token}/`)) {
      res.writeHead(404).end();
      return;
    }
    const size = this.store.size;
    let start = 0;
    let end = size - 1;
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (range) {
      if (range[1] === '' && range[2] !== '') {
        start = Math.max(0, size - Number(range[2]));
      } else {
        start = Number(range[1] || 0);
        if (range[2] !== '') end = Math.min(size - 1, Number(range[2]));
      }
      if (start >= size || start > end) {
        res.writeHead(416, { 'content-range': `bytes */${size}` }).end();
        return;
      }
    }
    res.writeHead(range ? 206 : 200, {
      'content-type': 'application/octet-stream',
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
      ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (req.method === 'HEAD') return res.end();

    let pos = start;
    while (pos <= end && !res.destroyed) {
      const piece = Math.floor(pos / PIECE_SIZE);
      this.need(piece);
      if (!(await this.waitForPiece(piece, req))) return;
      const len = Math.min(end + 1, (piece + 1) * PIECE_SIZE) - pos;
      const data = await this.store.readRange(pos, len);
      pos += len;
      if (!res.write(data)) await new Promise((r) => res.once('drain', r));
    }
    res.end();
  }

  close() {
    this.server.close();
    this.server.closeAllConnections && this.server.closeAllConnections();
  }
}

// 1080p streaming: serves an HLS playlist covering the whole movie (worked out from its length)
// plus the 4-second chunks, each request waiting until that chunk has arrived.
class HlsServer {
  /**
   * @param {import('./fileio').SegmentStore} store
   * @param {{duration:number, segmentSeconds:number}} info
   * @param {(segment:number) => void} onNeed
   */
  constructor(store, info, onNeed) {
    this.store = store;
    this.info = info;
    this.onNeed = onNeed;
    this.finalCount = null; // set when the host has converted everything
    this.token = crypto.randomBytes(12).toString('hex');
    this.server = http.createServer((req, res) => this.handle(req, res).catch(() => res.destroy()));
  }

  async start() {
    await new Promise((resolve) => this.server.listen(0, '127.0.0.1', resolve));
  }

  get prefix() {
    return `http://127.0.0.1:${this.server.address().port}/${this.token}/`;
  }

  url() {
    return `${this.prefix}index.m3u8`;
  }

  playlist() {
    const { duration, segmentSeconds } = this.info;
    const count = this.finalCount || Math.ceil(duration / segmentSeconds);
    let out = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${segmentSeconds + 1}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n`;
    for (let i = 0; i < count; i++) {
      const dur = i < count - 1 ? segmentSeconds : Math.max(0.04, duration - segmentSeconds * (count - 1));
      out += `#EXTINF:${dur.toFixed(6)},\nseg${String(i).padStart(5, '0')}.ts\n`;
    }
    return `${out}#EXT-X-ENDLIST\n`;
  }

  waitFor(i, req) {
    if (this.store.has(i)) return Promise.resolve(true);
    return new Promise((resolve) => {
      const onPiece = (n) => n === i && finish(true);
      const onClose = () => finish(false);
      const finish = (ok) => {
        this.store.off('piece', onPiece);
        req.off('close', onClose);
        resolve(ok);
      };
      this.store.on('piece', onPiece);
      req.on('close', onClose);
    });
  }

  async handle(req, res) {
    const rest = req.url.startsWith(`/${this.token}/`) ? req.url.slice(this.token.length + 2) : null;
    if (rest === 'index.m3u8') {
      res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl' }).end(this.playlist());
      return;
    }
    const m = rest && /^seg(\d{5})\.ts$/.exec(rest);
    if (!m) return res.writeHead(404).end();
    const i = Number(m[1]);
    if (this.finalCount != null && i >= this.finalCount) return res.writeHead(404).end();
    this.onNeed(i);
    if (!(await this.waitFor(i, req))) return;
    const data = await this.store.readPiece(i);
    res.writeHead(200, { 'content-type': 'video/mp2t', 'content-length': data.length }).end(data);
  }

  close() {
    this.server.close();
    this.server.closeAllConnections && this.server.closeAllConnections();
  }
}

module.exports = { StreamServer, HlsServer };
