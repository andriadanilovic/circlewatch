const { app, BrowserWindow, dialog, ipcMain, shell } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');
const { MovieReader, MovieWriter } = require('./fileio');
const { VIDEO_EXTENSIONS, isValidMovie } = require('./videos');

const reader = new MovieReader();
let writer = null; // created once the app is ready (needs the Videos folder path)
const pickedPaths = new Set(); // only files the user chose may be hosted

// The room server address. Replaced with the hosted server once it's deployed.
const SERVER_URL = process.env.CIRCLEWATCH_SERVER || 'ws://localhost:8080';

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
}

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
  if (typeof filePath === 'string' && filePath.startsWith(writer.folder)) shell.showItemInFolder(filePath);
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
  writer = new MovieWriter(path.join(app.getPath('videos'), 'CircleWatch'));
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
