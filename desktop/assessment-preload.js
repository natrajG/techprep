const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("assessment", {
  pair: () => ipcRenderer.invoke("assessment-pair"),
  take: () => ipcRenderer.invoke("assessment-take"),
});
