const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { MovieReader, MovieWriter } = require('./fileio');
const { VIDEO_EXTENSIONS, isValidMovie } = require('./videos');
const { Player } = require('./player');

const reader = new MovieReader();
let writer = null; // created once the app is ready (needs the Videos folder path)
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
  if (!pickedPaths.has(filePath) && !isInsideFolder(filePath, writer.folder)) throw new Error('Not a CircleWatch movie');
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
  if (action && action.type === 'fullscreen') {
    mainWin.setFullScreen(!mainWin.isFullScreen());
    return;
  }
  if (action && action.type === 'exit-fullscreen') {
    if (mainWin.isFullScreen()) mainWin.setFullScreen(false);
    return;
  }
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
ipcMain.handle('host-read', (_e, offset, length) => reader.read(Number(offset), Math.min(Number(length), 4 * 1024 * 1024)));
ipcMain.handle('host-close', () => reader.close());

// ---- Friend: save the incoming movie ----
ipcMain.handle('recv-open', (_e, name, size) => writer.open(name, size));
ipcMain.handle('recv-write', (_e, data) => writer.write(data));
ipcMain.handle('recv-finish', () => writer.finish());
ipcMain.handle('recv-close', () => writer.close());
ipcMain.handle('show-in-folder', (_e, filePath) => {
  if (isInsideFolder(filePath, writer.folder)) shell.showItemInFolder(filePath);
});

ipcMain.handle('config', () => ({ serverUrl: SERVER_URL }));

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
  writer = new MovieWriter(process.env.CIRCLEWATCH_VIDEOS || path.join(app.getPath('videos'), 'CircleWatch'));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
