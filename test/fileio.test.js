// Tests for saving the incoming movie: writing, resuming, finishing, safe names.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { safeFileName, MovieReader, MovieWriter } = require('../app/fileio');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-test-'));
  try {
    assert.equal(safeFileName('../../evil/Movie: Part 1?.mkv'), 'Movie_ Part 1_.mkv');
    assert.equal(safeFileName('C:\\Users\\x\\film.mkv'), 'film.mkv');
    assert.equal(safeFileName(''), 'movie');
    console.log('ok  file names are made safe');

    const data = Buffer.alloc(10_000_000);
    for (let i = 0; i < data.length; i++) data[i] = (i * 31) & 0xff;
    const src = path.join(dir, 'src.mkv');
    await fs.writeFile(src, data);

    const reader = new MovieReader();
    await reader.open(src);
    assert.deepEqual(await reader.read(5, 3), data.subarray(5, 8));
    assert.equal((await reader.read(data.length - 2, 10)).length, 2);
    console.log('ok  host reads pieces of the movie');

    const outDir = path.join(dir, 'out');
    // First attempt: copy 40%, then stop.
    let w = new MovieWriter(outDir);
    let info = await w.open('Film.mkv', data.length);
    assert.deepEqual([info.offset, info.done], [0, false]);
    await w.write(new Uint8Array(await reader.read(0, 4_000_000)));
    await w.close();

    // Second attempt resumes where it stopped.
    w = new MovieWriter(outDir);
    info = await w.open('Film.mkv', data.length);
    assert.equal(info.offset, 4_000_000);
    for (let off = info.offset; off < data.length; off += 1_000_000) {
      await w.write(new Uint8Array(await reader.read(off, 1_000_000)));
    }
    const result = await w.finish();
    assert.ok(result.ok);
    assert.equal(result.path, path.join(outDir, 'Film.mkv'));
    assert.ok((await fs.readFile(result.path)).equals(data));
    console.log('ok  interrupted copy resumes and ends up identical');

    // Joining again with the movie already copied: nothing to download.
    w = new MovieWriter(outDir);
    info = await w.open('Film.mkv', data.length);
    assert.deepEqual([info.offset, info.done], [data.length, true]);
    console.log('ok  existing complete copy is reused');

    // Incomplete copy is not renamed.
    w = new MovieWriter(outDir);
    await w.open('Other.mkv', 100);
    await w.write(new Uint8Array(50));
    assert.equal((await w.finish()).ok, false);
    console.log('ok  incomplete copy is reported, not renamed');

    await assert.rejects(new MovieWriter(outDir).open('setup.exe', 1000), /isn't a video/);
    await assert.rejects(new MovieWriter(outDir).open('movie.mkv.exe', 1000), /isn't a video/);
    w = new MovieWriter(outDir);
    await w.open('Tiny.mp4', 10);
    await assert.rejects(w.write(new Uint8Array(11)), /more data/);
    await w.close();
    console.log('ok  non-video files and oversized data are refused');

    await reader.close();
    console.log('\nAll file tests passed.');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
