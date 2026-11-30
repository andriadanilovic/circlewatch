const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('circlewatch', {
  config: () => ipcRenderer.invoke('config'),
  pickMovie: () => ipcRenderer.invoke('pick-movie'),
  // For drag and drop: turn a dropped File into its path on disk, then describe it.
  describeDroppedFile: (file) => ipcRenderer.invoke('describe-file', webUtils.getPathForFile(file)),

  // Host: read pieces of the movie being shared, with their fingerprints.
  hostOpen: (filePath) => ipcRenderer.invoke('host-open', filePath),
  host: {
    readPiece: (index) => ipcRenderer.invoke('host-piece', index),
    hashes: (list) => ipcRenderer.invoke('host-hashes', list),
  },
  hostClose: () => ipcRenderer.invoke('host-close'),

  // Friend: store pieces as they arrive (and share them on).
  store: {
    open: (name, size) => ipcRenderer.invoke('store-open', name, size),
    writePiece: (index, data) => ipcRenderer.invoke('store-write', index, data),
    readPiece: (index) => ipcRenderer.invoke('store-read', index),
    close: () => ipcRenderer.invoke('store-close'),
  },
  streamUrl: (name) => ipcRenderer.invoke('stream-url', name),
  onStreamNeed: (fn) => ipcRenderer.on('stream-need', (_e, piece) => fn(piece)),
  showInFolder: (filePath) => ipcRenderer.invoke('show-in-folder', filePath),
});

// Playback: the main screen keeps the movie in sync with the room.
contextBridge.exposeInMainWorld('cwPlayer', {
  open: (filePath) => ipcRenderer.invoke('player-open', filePath),
  close: () => ipcRenderer.invoke('player-close'),
  read: () => ipcRenderer.invoke('player-read'),
  apply: (cmd) => ipcRenderer.invoke('player-apply', cmd),
  local: (action, value) => ipcRenderer.invoke('player-local', action, value),
  updateOverlay: (view) => ipcRenderer.send('overlay-view', view),
  toast: (text) => ipcRenderer.send('overlay-toast', text),
  onAction: (fn) => ipcRenderer.on('player-action', (_e, action) => fn(action)),
  onClosed: (fn) => ipcRenderer.on('player-closed', () => fn()),
});
