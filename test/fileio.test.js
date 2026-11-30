// Tests for piece storage (any order, resume, finish) and the local streaming server.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { safeFileName, MovieReader, PieceStore, PIECE_SIZE, pieceCount, sha256 } = require('../app/fileio');
const { StreamServer } = require('../app/streamserver');

(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cw-test-'));
  try {
    assert.equal(safeFileName('../../evil/Movie: Part 1?.mkv'), 'Movie_ Part 1_.mkv');
    assert.equal(safeFileName('C:\\Users\\x\\film.mkv'), 'film.mkv');
    assert.equal(safeFileName(''), 'movie');
    console.log('ok  file names are made safe');

    const size = 5 * PIECE_SIZE + 12345; // last piece is short
    const data = Buffer.alloc(size);
    for (let i = 0; i < size; i++) data[i] = (i * 31 + (i >> 11)) & 0xff;
    const src = path.join(dir, 'src.mkv');
    await fs.writeFile(src, data);
    const count = pieceCount(size);
    assert.equal(count, 6);

    const reader = new MovieReader();
    await reader.open(src);
    const p5 = await reader.readPiece(5);
    assert.equal(p5.data.length, 12345);
    assert.equal(p5.hash, sha256(data.subarray(5 * PIECE_SIZE)));
    assert.deepEqual((await reader.hashesFor([0]))[0], [0, sha256(data.subarray(0, PIECE_SIZE))]);
    console.log('ok  host reads pieces with fingerprints');

    const outDir = path.join(dir, 'out');
    // First session: pieces 4, 1, 5 arrive (any order), then the app closes.
    let store = new PieceStore(outDir);
    let info = await store.open('Film.mkv', size);
    assert.equal(info.done, false);
    for (const i of [4, 1, 5]) await store.writePiece(i, (await reader.readPiece(i)).data);
    assert.deepEqual(await store.readPiece(4), data.subarray(4 * PIECE_SIZE, 5 * PIECE_SIZE));
    await assert.rejects(store.readPiece(0), /Don't have/);
    await assert.rejects(store.writePiece(2, Buffer.alloc(10)), /wrong size/);
    await store.close();

    // Second session resumes: only the missing pieces are needed.
    store = new PieceStore(outDir);
    info = await store.open('Film.mkv', size);
    const have = Buffer.from(info.have, 'base64');
    assert.deepEqual([...have], [0, 1, 0, 0, 1, 1]);
    let result;
    for (const i of [0, 2, 3]) result = await store.writePiece(i, (await reader.readPiece(i)).data);
    assert.equal(result.done, true);
    assert.equal(result.path, path.join(outDir, 'Film.mkv'));
    assert.ok((await fs.readFile(result.path)).equals(data));
    await assert.rejects(fs.stat(`${result.path}.part.pieces`));
    // Still readable after finishing, so it can keep sharing with others.
    assert.deepEqual(await store.readPiece(5), data.subarray(5 * PIECE_SIZE));
    await store.close();
    console.log('ok  pieces in any order, resume after closing, identical result');

    store = new PieceStore(outDir);
    info = await store.open('Film.mkv', size);
    assert.equal(info.done, true);
    await store.close();
    console.log('ok  existing complete copy is reused');

    await assert.rejects(new PieceStore(outDir).open('setup.exe', 1000), /isn't a video/);
    await assert.rejects(new PieceStore(outDir).open('movie.mkv.exe', 1000), /isn't a video/);
    console.log('ok  non-video files are refused');

    // Streaming server: a read waits for a missing piece and asks for it.
    store = new PieceStore(path.join(dir, 'stream'));
    await store.open('Stream.mkv', size);
    const needed = [];
    const server = new StreamServer(store, (p) => needed.push(p));
    await server.start();
    const url = server.url('Stream.mkv');
    await store.writePiece(0, (await reader.readPiece(0)).data);
    let res = await fetch(url, { headers: { range: 'bytes=100-199' } });
    assert.equal(res.status, 206);
    assert.equal(res.headers.get('content-range'), `bytes 100-199/${size}`);
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), data.subarray(100, 200));
    const start = 3 * PIECE_SIZE - 50;
    const pending = fetch(url, { headers: { range: `bytes=${start}-${start + 99}` } });
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(needed.slice(-1), [2]); // it asked for piece 2 and is waiting
    await store.writePiece(2, (await reader.readPiece(2)).data);
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(needed.slice(-1), [3]);
    await store.writePiece(3, (await reader.readPiece(3)).data);
    res = await pending;
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), data.subarray(start, start + 100));
    assert.equal((await fetch(url.replace(server.token, 'wrong'))).status, 404);
    server.close();
    await store.close();
    console.log('ok  streaming waits for missing pieces and asks for them');

    await reader.close();
    console.log('\nAll file tests passed.');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
})().catch((err) => {
  console.error('FAIL', err);
  process.exit(1);
});
