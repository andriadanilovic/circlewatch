const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('circlewatch', {
  config: () => ipcRenderer.invoke('config'),
  pickMovie: () => ipcRenderer.invoke('pick-movie'),
  // For drag and drop: turn a dropped File into its path on disk, then describe it.
  describeDroppedFile: (file) => ipcRenderer.invoke('describe-file', webUtils.getPathForFile(file)),

  // Host: read pieces of the movie being shared.
  hostOpen: (filePath) => ipcRenderer.invoke('host-open', filePath),
  hostRead: (offset, length) => ipcRenderer.invoke('host-read', offset, length),
  hostClose: () => ipcRenderer.invoke('host-close'),

  // Friend: save the movie as it arrives.
  recv: {
    open: (name, size) => ipcRenderer.invoke('recv-open', name, size),
    write: (data) => ipcRenderer.invoke('recv-write', data),
    finish: () => ipcRenderer.invoke('recv-finish'),
    close: () => ipcRenderer.invoke('recv-close'),
  },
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
