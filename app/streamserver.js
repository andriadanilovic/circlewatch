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

module.exports = { StreamServer };
