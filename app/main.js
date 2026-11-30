const { app, BrowserWindow, dialog, ipcMain } = require('electron');
const path = require('node:path');
const fs = require('node:fs/promises');

// The room server address. Replaced with the hosted server once it's deployed.
const SERVER_URL = process.env.CIRCLEWATCH_SERVER || 'ws://localhost:8080';

const VIDEO_EXTENSIONS = ['mkv', 'mp4', 'm4v', 'mov', 'avi', 'webm', 'ts', 'm2ts', 'wmv'];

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
  return { path: filePath, name: path.basename(filePath), size: stat.size };
}

ipcMain.handle('config', () => ({ serverUrl: SERVER_URL }));

ipcMain.handle('pick-movie', async (event) => {
  const win = BrowserWindow.fromWebContents(event.sender);
  const result = await dialog.showOpenDialog(win, {
    title: 'Choose a movie',
    properties: ['openFile'],
    filters: [
      { name: 'Videos', extensions: VIDEO_EXTENSIONS },
      { name: 'All files', extensions: ['*'] },
    ],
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
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
