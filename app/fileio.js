// File access for the movie copy. Runs in the main process (plain Node, no Electron),
// so it can be tested on its own.
//
// The movie is handled in 1 MB "pieces". Friends can receive pieces in any order and
// from anyone; each piece is checked against the host's SHA-256 fingerprint before use.

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { isValidMovie } = require('./videos');

const PIECE_SIZE = 1024 * 1024;

// Keep only a safe file name: no folders, no characters Windows refuses.
function safeFileName(name) {
  // The name comes from another PC, so split on both / and \ whatever OS we're on.
  const base = String(name || '').split(/[\\/]/).pop();
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
  return cleaned.slice(0, 180) || 'movie';
}

function pieceCount(size) {
  return Math.ceil(size / PIECE_SIZE);
}

function pieceLength(size, index) {
  return Math.min(PIECE_SIZE, size - index * PIECE_SIZE);
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// Host side: reads pieces of the movie being hosted, with their fingerprints.
class MovieReader {
  constructor() {
    this.filePath = null;
    this.handle = null;
    this.size = 0;
    this.hashes = new Map();
  }

  async open(filePath) {
    await this.close();
    this.handle = await fs.open(filePath, 'r');
    this.size = (await this.handle.stat()).size;
    this.filePath = filePath;
    this.hashes = new Map();
  }

  async readPiece(index) {
    if (!this.handle) throw new Error('No movie is open');
    if (!(index >= 0 && index < pieceCount(this.size))) throw new Error('No such piece');
    const len = pieceLength(this.size, index);
    const buf = Buffer.alloc(len);
    await this.handle.read(buf, 0, len, index * PIECE_SIZE);
    let hash = this.hashes.get(index);
    if (!hash) {
      hash = sha256(buf);
      this.hashes.set(index, hash);
    }
    return { data: buf, hash };
  }

  async hashesFor(indices) {
    const out = [];
    for (const i of indices) out.push([i, (await this.readPiece(i)).hash]);
    return out;
  }

  async close() {
    if (this.handle) await this.handle.close();
    this.handle = null;
    this.filePath = null;
  }
}

// Friend side: stores pieces as they arrive in "<name>.part", with a record of which pieces
// it has in "<name>.part.pieces", so an interrupted copy resumes. When every piece is there
// the file is renamed to its real name.
class PieceStore extends EventEmitter {
  constructor(folder) {
    super();
    this.folder = folder;
    this.handle = null;
    this.size = 0;
    this.count = 0;
    this.have = null; // Uint8Array, 1 byte per piece (simple and fast)
    this.haveCount = 0;
    this.finalPath = null;
    this.partPath = null;
    this.saveTimer = null;
  }

  get done() {
    return this.count > 0 && this.haveCount === this.count;
  }

  /** @returns {{have: string (base64), done: boolean, path: string, pieceSize: number}} */
  async open(name, size) {
    await this.close();
    size = Number(size);
    // Only ever save video files. A program or document disguised as "the movie" is refused.
    if (!isValidMovie({ name: safeFileName(name), size })) {
      throw new Error("The host is sharing a file that isn't a video, so it was not downloaded.");
    }
    await fs.mkdir(this.folder, { recursive: true });
    this.size = size;
    this.count = pieceCount(size);
    this.finalPath = path.join(this.folder, safeFileName(name));
    this.partPath = `${this.finalPath}.part`;
    this.have = new Uint8Array(this.count);
    this.haveCount = 0;

    // Already have the whole movie from an earlier room?
    const existing = await fs.stat(this.finalPath).catch(() => null);
    if (existing && existing.size === size) {
      this.have.fill(1);
      this.haveCount = this.count;
      this.handle = await fs.open(this.finalPath, 'r');
      return this.summary();
    }

    // Resume an earlier partial copy, if its piece record matches.
    const record = await fs.readFile(`${this.partPath}.pieces`).catch(() => null);
    const part = await fs.stat(this.partPath).catch(() => null);
    if (record && part && record.length === this.count) {
      for (let i = 0; i < this.count; i++) if (record[i]) this.have[i] = 1;
      this.haveCount = this.have.reduce((a, b) => a + b, 0);
      this.handle = await fs.open(this.partPath, 'r+');
    } else {
      this.handle = await fs.open(this.partPath, 'w+');
    }
    if (this.done) await this.finish();
    return this.summary();
  }

  summary() {
    return {
      have: Buffer.from(this.have).toString('base64'),
      done: this.done,
      path: this.done ? this.finalPath : this.partPath,
      pieceSize: PIECE_SIZE,
    };
  }

  has(index) {
    return !!(this.have && this.have[index]);
  }

  /** Save one verified piece. Returns { done, path } once the whole movie is there. */
  async writePiece(index, data) {
    if (!this.handle) throw new Error('No download is open');
    if (!(index >= 0 && index < this.count)) throw new Error('No such piece');
    const buf = Buffer.from(data.buffer ? data.buffer : data, data.byteOffset || 0, data.byteLength);
    if (buf.length !== pieceLength(this.size, index)) throw new Error('Piece has the wrong size');
    if (this.have[index]) return { done: this.done, path: this.done ? this.finalPath : this.partPath };
    await this.handle.write(buf, 0, buf.length, index * PIECE_SIZE);
    this.have[index] = 1;
    this.haveCount++;
    this.emit('piece', index);
    if (this.done) {
      await this.finish();
      return { done: true, path: this.finalPath };
    }
    this.scheduleSave();
    return { done: false, path: this.partPath };
  }

  async readPiece(index) {
    if (!this.has(index)) throw new Error("Don't have that piece yet");
    const len = pieceLength(this.size, index);
    const buf = Buffer.alloc(len);
    await this.handle.read(buf, 0, len, index * PIECE_SIZE);
    return buf;
  }

  /** Read any byte range, waiting for missing pieces (used by streaming playback). */
  async readRange(start, length) {
    const buf = Buffer.alloc(length);
    await this.handle.read(buf, 0, length, start);
    return buf;
  }

  scheduleSave() {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveRecord().catch(() => {});
    }, 2000);
  }

  async saveRecord() {
    if (!this.have || this.done) return;
    await fs.writeFile(`${this.partPath}.pieces`, Buffer.from(this.have));
  }

  async finish() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.handle) await this.handle.close();
    this.handle = null;
    const stat = await fs.stat(this.partPath).catch(() => null);
    if (stat) {
      if (stat.size !== this.size) await fs.truncate(this.partPath, this.size);
      await fs.rename(this.partPath, this.finalPath);
    }
    await fs.rm(`${this.partPath}.pieces`, { force: true });
    // Keep it open for reading, so we can keep sharing pieces with others.
    this.handle = await fs.open(this.finalPath, 'r');
    this.emit('done', this.finalPath);
  }

  async close() {
    clearTimeout(this.saveTimer);
    this.saveTimer = null;
    if (this.handle && !this.done) await this.saveRecord().catch(() => {});
    if (this.handle) await this.handle.close();
    this.handle = null;
  }
}

// Friend side, 1080p streaming: stores the converted 4-second chunks as separate files in
// "<movie name>.1080p/". Kept afterwards, so rewatching or rejoining doesn't fetch them again.
class SegmentStore extends EventEmitter {
  constructor(folder) {
    super();
    this.folder = folder;
    this.dir = null;
    this.have = null;
    this.haveCount = 0;
    this.count = 0;
  }

  segPath(i) {
    return path.join(this.dir, `seg${String(i).padStart(5, '0')}.ts`);
  }

  async open(name, count) {
    this.count = Math.max(1, Math.min(100000, Number(count) || 1));
    const base = safeFileName(name).replace(/\.[^.]+$/, '');
    this.dir = path.join(this.folder, `${base}.1080p`);
    await fs.mkdir(this.dir, { recursive: true });
    this.have = new Uint8Array(this.count);
    this.haveCount = 0;
    for (const f of await fs.readdir(this.dir)) {
      const m = /^seg(\d{5})\.ts$/.exec(f);
      if (m && Number(m[1]) < this.count) {
        this.have[Number(m[1])] = 1;
        this.haveCount++;
      }
    }
    return { have: Buffer.from(this.have).toString('base64'), done: false, path: this.dir };
  }

  has(i) {
    return !!(this.have && this.have[i]);
  }

  async writePiece(i, data) {
    if (!(i >= 0 && i < this.count)) throw new Error('No such part');
    if (this.have[i]) return { done: false, path: this.dir };
    const buf = Buffer.from(data.buffer ? data.buffer : data, data.byteOffset || 0, data.byteLength);
    // Write to a temporary name first, so a half-written chunk is never mistaken for a whole one.
    await fs.writeFile(`${this.segPath(i)}.tmp`, buf);
    await fs.rename(`${this.segPath(i)}.tmp`, this.segPath(i));
    this.have[i] = 1;
    this.haveCount++;
    this.emit('piece', i);
    return { done: false, path: this.dir };
  }

  async readPiece(i) {
    if (!this.has(i)) throw new Error("Don't have that part yet");
    return fs.readFile(this.segPath(i));
  }

  async close() {}
}

module.exports = { SegmentStore, PIECE_SIZE, safeFileName, pieceCount, pieceLength, sha256, MovieReader, PieceStore };
