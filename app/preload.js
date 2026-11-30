const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('circlewatch', {
  config: () => ipcRenderer.invoke('config'),
  pickMovie: () => ipcRenderer.invoke('pick-movie'),
  // For drag and drop: turn a dropped File into its path on disk, then describe it.
  describeDroppedFile: (file) => ipcRenderer.invoke('describe-file', webUtils.getPathForFile(file)),
});
