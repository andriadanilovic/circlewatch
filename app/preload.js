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

  // 1080p streaming. Host: convert in the background. Friend: store chunks, play them.
  transcodeStart: (filePath) => ipcRenderer.invoke('transcode-start', filePath),
  transcodeStop: () => ipcRenderer.invoke('transcode-stop'),
  onTranscode: (fn) => {
    for (const ev of ['segment', 'done', 'progress', 'error']) {
      ipcRenderer.on(`transcode-${ev}`, (_e, data) => fn(ev, data));
    }
  },
  segHost: {
    readPiece: (i) => ipcRenderer.invoke('transcode-read', i),
    hashes: (list) => ipcRenderer.invoke('transcode-hashes', list),
  },
  segStore: {
    open: (name, count) => ipcRenderer.invoke('seg-open', name, count),
    writePiece: (i, data) => ipcRenderer.invoke('seg-write', i, data),
    readPiece: (i) => ipcRenderer.invoke('seg-read', i),
    close: () => ipcRenderer.invoke('seg-close'),
  },
  hlsUrl: (info) => ipcRenderer.invoke('hls-url', info),
  hlsFinal: (n) => ipcRenderer.invoke('hls-final', n),
  onStreamNeed: (fn) => ipcRenderer.on('stream-need', (_e, piece) => fn(piece)),
  showInFolder: (filePath) => ipcRenderer.invoke('show-in-folder', filePath),

  // Screen sharing: only the movie player's sound (16-bit 48 kHz stereo chunks).
  movieAudio: {
    start: () => ipcRenderer.invoke('movie-audio-start'),
    stop: () => ipcRenderer.invoke('movie-audio-stop'),
    onChunk: (fn) => ipcRenderer.on('movie-audio', (_e, chunk) => fn(chunk)),
  },

  // Updates from GitHub releases: check, download, restart into the new version.
  updates: {
    status: () => ipcRenderer.invoke('update-status'),
    check: () => ipcRenderer.invoke('update-check'),
    download: () => ipcRenderer.invoke('update-download'),
    install: () => ipcRenderer.invoke('update-install'),
    onStatus: (fn) => ipcRenderer.on('update-status', (_e, status) => fn(status)),
  },
});

// Playback: the main screen keeps the movie in sync with the room.
contextBridge.exposeInMainWorld('cwPlayer', {
  open: (filePath) => ipcRenderer.invoke('player-open', filePath),
  close: () => ipcRenderer.invoke('player-close'),
  fullScreen: () => ipcRenderer.invoke('player-fullscreen'),
  setMode: (mode) => ipcRenderer.invoke('player-mode', mode),
  getMode: () => ipcRenderer.invoke('player-mode-get'),
  showLog: () => ipcRenderer.invoke('player-log'),
  read: () => ipcRenderer.invoke('player-read'),
  apply: (cmd) => ipcRenderer.invoke('player-apply', cmd),
  local: (action, value) => ipcRenderer.invoke('player-local', action, value),
  updateOverlay: (view) => ipcRenderer.send('overlay-view', view),
  toast: (text) => ipcRenderer.send('overlay-toast', text),
  onAction: (fn) => ipcRenderer.on('player-action', (_e, action) => fn(action)),
  onClosed: (fn) => ipcRenderer.on('player-closed', () => fn()),
});
