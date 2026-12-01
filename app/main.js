const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { MovieReader, PieceStore, SegmentStore, PIECE_SIZE } = require('./fileio');
const { StreamServer, HlsServer } = require('./streamserver');
const { Transcoder } = require('./transcoder');
const { VIDEO_EXTENSIONS, isValidMovie } = require('./videos');
const { Player } = require('./player');

const fsSync = require('node:fs');

// Small saved settings (e.g. which way to show the movie).
function settingsPath() {
  return path.join(app.getPath('userData'), 'settings.json');
}
function loadSettings() {
  try {
    return JSON.parse(fsSync.readFileSync(settingsPath(), 'utf8'));
  } catch {
    return {};
  }
}
function saveSettings(patch) {
  const next = { ...loadSettings(), ...patch };
  try {
    fsSync.writeFileSync(settingsPath(), JSON.stringify(next, null, 2));
  } catch {}
  return next;
}

// Diagnostics only: CIRCLEWATCH_DCOMP=off turns off Chromium's DirectComposition on Windows.
if (process.platform === 'win32' && process.env.CIRCLEWATCH_DCOMP === 'off') app.commandLine.appendSwitch('disable-direct-composition');

const reader = new MovieReader();
let store = null; // friend's copy of the movie; created once the app is ready (needs the Videos folder)
let streamServer = null;
let segStore = null; // friend, 1080p: converted chunks
let hlsServer = null;
const transcoder = new Transcoder(); // host, 1080p

function toMain(channel, data) {
  if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send(channel, data);
}
transcoder.on('segment', (seg) => toMain('transcode-segment', seg));
transcoder.on('done', (count) => toMain('transcode-done', count));
transcoder.on('progress', (p) => toMain('transcode-progress', p));
transcoder.on('error', (msg) => toMain('transcode-error', msg));
let mainWin = null;
let player = null;
const pickedPaths = new Set(); // only files the user chose may be hosted

// The room server address: config.json (written by the installer build), or an override for testing.
const SERVER_URL = process.env.CIRCLEWATCH_SERVER || require('./config.json').serverUrl;

function createWindow() {
  const win = new BrowserWindow({
    width: 1200,
    height: 760,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#07070A',
    title: 'CircleWatch',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  mainWin = win;
  player = new Player(win, { mode: process.env.CIRCLEWATCH_PLAYER || loadSettings().playerMode || 'embedded' });
  win.on('closed', () => {
    player.close();
    mainWin = null;
  });
}

function isInsideFolder(filePath, folder) {
  return typeof filePath === 'string' && path.resolve(filePath).startsWith(path.resolve(folder) + path.sep);
}

// ---- Playback ----
// The main screen runs the sync engine; the overlay shows the controls. Both talk to mpv here.
ipcMain.handle('player-open', async (_e, filePath) => {
  // Only the movie the host picked, or a copy CircleWatch saved, can be played.
  const isStream =
    typeof filePath === 'string' &&
    ((streamServer && filePath.startsWith(`http://127.0.0.1:${streamServer.server.address().port}/${streamServer.token}/`)) ||
      (hlsServer && filePath.startsWith(hlsServer.prefix)));
  if (!isStream && !pickedPaths.has(filePath) && !isInsideFolder(filePath, store.folder)) throw new Error('Not a CircleWatch movie');
  await player.open(filePath);
});
ipcMain.handle('player-close', () => player.close());
// "Picture black?": switch to mpv's own window (saved for next time) and reopen the movie.
ipcMain.handle('player-mode', async (_e, mode) => {
  saveSettings({ playerMode: mode === 'window' ? 'window' : 'embedded' });
  player.setMode(mode);
  return player.mode;
});
ipcMain.handle('player-mode-get', () => player.mode);
ipcMain.handle('player-log', () => {
  const { Player: P } = require('./player');
  shell.showItemInFolder(P.logPath());
});
ipcMain.handle('player-read', () => player.readState());
ipcMain.handle('player-apply', (_e, cmd) => player.apply(cmd || {}));
ipcMain.handle('player-local', (_e, action, value) => player.local(action, value));
ipcMain.on('overlay-view', (_e, view) => player.sendToOverlay('view', view));
ipcMain.on('overlay-toast', (_e, text) => player.sendToOverlay('toast', text));
// Clicks and keys in the overlay go to the main screen, which shares them with the room.
ipcMain.on('overlay-action', (_e, action) => {
  if (action && action.type === 'fullscreen') return player.toggleFullScreen();
  if (action && action.type === 'exit-fullscreen') return player.toggleFullScreen(false);
  if (mainWin) mainWin.webContents.send('player-action', action);
});

async function describeFile(filePath) {
  const stat = await fs.stat(filePath);
  if (!stat.isFile()) throw new Error('Not a file');
  const movie = { path: filePath, name: path.basename(filePath), size: stat.size };
  if (!isValidMovie(movie)) {
    return { error: `Only video files can be shared (${VIDEO_EXTENSIONS.slice(0, 6).join(', ')}, …).` };
  }
  pickedPaths.add(filePath);
  return movie;
}

// ---- Host: read pieces of the hosted movie ----
ipcMain.handle('host-open', async (_e, filePath) => {
  if (!pickedPaths.has(filePath)) throw new Error('That file was not chosen to host');
  await reader.open(filePath);
});
// For testing only: CIRCLEWATCH_TEST_UPLOAD_RATE (bytes/s) imitates a slow home upload.
const TEST_RATE = Number(process.env.CIRCLEWATCH_TEST_UPLOAD_RATE) || 0;
let nextFree = 0;
async function testThrottle(bytes) {
  if (!TEST_RATE) return;
  const now = Date.now();
  const start = Math.max(now, nextFree);
  nextFree = start + (bytes / TEST_RATE) * 1000;
  await new Promise((r) => setTimeout(r, nextFree - now));
}
ipcMain.handle('host-piece', async (_e, index) => {
  const piece = await reader.readPiece(Number(index));
  await testThrottle(piece.data.length);
  return piece;
});
ipcMain.handle('host-hashes', (_e, list) => reader.hashesFor((Array.isArray(list) ? list : []).slice(0, 512).map(Number)));
ipcMain.handle('host-close', () => reader.close());

// ---- Friend: store the movie's pieces as they arrive ----
ipcMain.handle('store-open', (_e, name, size) => store.open(name, size));
ipcMain.handle('store-write', (_e, index, data) => store.writePiece(Number(index), data));
ipcMain.handle('store-read', (_e, index) => store.readPiece(Number(index)));
ipcMain.handle('store-close', async () => {
  if (streamServer) streamServer.close();
  streamServer = null;
  await store.close();
});
// Streaming: a local address mpv can play from while pieces are still arriving.
ipcMain.handle('stream-url', async (_e, name) => {
  if (!streamServer) {
    streamServer = new StreamServer(store, (piece) => {
      if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send('stream-need', piece);
    });
    await streamServer.start();
  }
  return streamServer.url(name);
});
// ---- 1080p streaming ----
// Host: convert the chosen movie in the background while friends watch.
ipcMain.handle('transcode-start', async (_e, filePath) => {
  if (!pickedPaths.has(filePath)) throw new Error('That file was not chosen to host');
  return transcoder.start(filePath, path.join(app.getPath('temp'), `circlewatch-1080p-${process.pid}`));
});
ipcMain.handle('transcode-read', (_e, i) => transcoder.readSegment(Number(i)));
ipcMain.handle('transcode-hashes', (_e, list) =>
  (Array.isArray(list) ? list : []).slice(0, 512).map((i) => [i, transcoder.segments[i] && transcoder.segments[i].hash]).filter((x) => x[1]),
);
ipcMain.handle('transcode-stop', () => transcoder.stop());
// Friend: keep the chunks, and play them through a local stream address.
ipcMain.handle('seg-open', (_e, name, count) => {
  segStore = new SegmentStore(store.folder);
  return segStore.open(name, count);
});
ipcMain.handle('seg-write', (_e, i, data) => segStore.writePiece(Number(i), data));
ipcMain.handle('seg-read', (_e, i) => segStore.readPiece(Number(i)));
ipcMain.handle('seg-close', () => {
  if (hlsServer) hlsServer.close();
  hlsServer = null;
});
ipcMain.handle('hls-url', async (_e, info) => {
  if (!hlsServer) {
    hlsServer = new HlsServer(
      segStore,
      { duration: Number(info.duration), segmentSeconds: Number(info.segmentSeconds) },
      (i) => toMain('stream-need', i),
    );
    await hlsServer.start();
  }
  return hlsServer.url();
});
ipcMain.handle('hls-final', (_e, n) => {
  if (hlsServer) hlsServer.finalCount = Number(n);
});

ipcMain.handle('show-in-folder', (_e, filePath) => {
  if (isInsideFolder(filePath, store.folder)) shell.showItemInFolder(filePath);
});

ipcMain.handle('config', () => ({ serverUrl: SERVER_URL, pieceSize: PIECE_SIZE }));

ipcMain.handle('pick-movie', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose a movie',
    properties: ['openFile'],
    filters: [{ name: 'Videos', extensions: VIDEO_EXTENSIONS }],
  });
  if (result.canceled || !result.filePaths[0]) return null;
  return describeFile(result.filePaths[0]);
});

ipcMain.handle('describe-file', async (_event, filePath) => {
  if (typeof filePath !== 'string') return null;
  try {
    return await describeFile(filePath);
  } catch {
    return null;
  }
});

app.whenReady().then(() => {
  // Diagnostics only: CIRCLEWATCH_TEST_PLAY=<file> opens the player on that file straight away.
  if (process.env.CIRCLEWATCH_TEST_PLAY) {
    setTimeout(async () => {
      const file = process.env.CIRCLEWATCH_TEST_PLAY;
      pickedPaths.add(file);
      await player.open(file);
      setTimeout(() => player.apply({ pause: false }), 1500);
    }, 1500);
  }
  store = new PieceStore(process.env.CIRCLEWATCH_VIDEOS || path.join(app.getPath('videos'), 'CircleWatch'));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
