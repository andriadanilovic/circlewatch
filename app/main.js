const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { MovieReader, PieceStore, PIECE_SIZE } = require('./fileio');
const { StreamServer } = require('./streamserver');
const { VIDEO_EXTENSIONS, isValidMovie } = require('./videos');
const { Player } = require('./player');

const reader = new MovieReader();
let store = null; // friend's copy of the movie; created once the app is ready (needs the Videos folder)
let streamServer = null;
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
  player = new Player(win);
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
  const isStream = streamServer && typeof filePath === 'string' && filePath.startsWith(`http://127.0.0.1:${streamServer.server.address().port}/${streamServer.token}/`);
  if (!isStream && !pickedPaths.has(filePath) && !isInsideFolder(filePath, store.folder)) throw new Error('Not a CircleWatch movie');
  await player.open(filePath);
});
ipcMain.handle('player-close', () => player.close());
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
  store = new PieceStore(process.env.CIRCLEWATCH_VIDEOS || path.join(app.getPath('videos'), 'CircleWatch'));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
