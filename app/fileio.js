// File access for the movie copy. Runs in the main process (plain Node, no Electron),
// so it can be tested on its own.

const fs = require('node:fs/promises');
const path = require('node:path');
const { isValidMovie } = require('./videos');

// Keep only a safe file name: no folders, no characters Windows refuses.
function safeFileName(name) {
  // The name comes from another PC, so split on both / and \ whatever OS we're on.
  const base = String(name || '').split(/[\\/]/).pop();
  const cleaned = base.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '').trim();
  return cleaned.slice(0, 180) || 'movie';
}

// Host side: reads pieces of the movie being hosted.
class MovieReader {
  constructor() {
    this.filePath = null;
    this.handle = null;
  }

  async open(filePath) {
    await this.close();
    this.handle = await fs.open(filePath, 'r');
    this.filePath = filePath;
  }

  async read(offset, length) {
    if (!this.handle) throw new Error('No movie is open');
    const buf = Buffer.alloc(length);
    const { bytesRead } = await this.handle.read(buf, 0, length, offset);
    return buf.subarray(0, bytesRead);
  }

  async close() {
    if (this.handle) await this.handle.close();
    this.handle = null;
    this.filePath = null;
  }
}

// Friend side: writes the incoming movie to "<name>.part", renamed when complete.
// If a "<name>.part" from an earlier attempt exists, the copy resumes from its end.
class MovieWriter {
  constructor(folder) {
    this.folder = folder;
    this.handle = null;
    this.size = 0;
    this.written = 0;
    this.finalPath = null;
    this.partPath = null;
  }

  /** @returns {{offset:number, done:boolean, path:string}} */
  async open(name, size) {
    await this.close();
    // Only ever save video files. A program or document disguised as "the movie" is refused.
    if (!isValidMovie({ name: safeFileName(name), size: Number(size) })) {
      throw new Error("The host is sharing a file that isn't a video, so it was not downloaded.");
    }
    await fs.mkdir(this.folder, { recursive: true });
    this.size = Number(size);
    this.finalPath = path.join(this.folder, safeFileName(name));
    this.partPath = `${this.finalPath}.part`;

    // Already have the whole movie from an earlier room?
    const existing = await fs.stat(this.finalPath).catch(() => null);
    if (existing && existing.size === this.size) {
      this.written = this.size;
      return { offset: this.size, done: true, path: this.finalPath };
    }

    const part = await fs.stat(this.partPath).catch(() => null);
    let offset = part && part.size <= this.size ? part.size : 0;
    this.handle = await fs.open(this.partPath, offset > 0 ? 'r+' : 'w');
    if (part && part.size > this.size) await this.handle.truncate(0);
    this.written = offset;
    return { offset, done: false, path: this.finalPath };
  }

  async write(data) {
    if (!this.handle) throw new Error('No download is open');
    if (this.written + data.byteLength > this.size) throw new Error('Received more data than the movie size');
    const buf = Buffer.from(data.buffer ? data.buffer : data, data.byteOffset || 0, data.byteLength);
    await this.handle.write(buf, 0, buf.length, this.written);
    this.written += buf.length;
    return this.written;
  }

  /** Finish the copy: checks the size and renames .part to the real name. */
  async finish() {
    if (!this.handle) return { path: this.finalPath, ok: this.written === this.size };
    await this.handle.close();
    this.handle = null;
    const stat = await fs.stat(this.partPath);
    if (stat.size !== this.size) return { path: this.partPath, ok: false };
    await fs.rename(this.partPath, this.finalPath);
    return { path: this.finalPath, ok: true };
  }

  async close() {
    if (this.handle) await this.handle.close();
    this.handle = null;
  }
}

module.exports = { safeFileName, MovieReader, MovieWriter };
