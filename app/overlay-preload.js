const { contextBridge, ipcRenderer } = require('electron');

// The overlay only shows controls and reports clicks; the main screen decides what happens.
contextBridge.exposeInMainWorld('cwOverlay', {
  action: (action) => ipcRenderer.send('overlay-action', action),
  local: (action, value) => ipcRenderer.invoke('player-local', action, value),
  onView: (fn) => ipcRenderer.on('view', (_e, view) => fn(view)),
  onState: (fn) => ipcRenderer.on('player-state', (_e, state) => fn(state)),
  onToast: (fn) => ipcRenderer.on('toast', (_e, text) => fn(text)),
});
