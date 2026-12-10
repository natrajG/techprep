const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("desktop", {
  platform: process.platform,
  audioSource: process.env.PULSE_SOURCE || "unavailable",
  setAlwaysOnTop: (on) => ipcRenderer.invoke("set-always-on-top", on),
  initializeContentProtection: (preference) => ipcRenderer.invoke("initialize-content-protection", preference),
  getContentProtection: () => ipcRenderer.invoke("get-content-protection"),
  setContentProtection: (enabled) => ipcRenderer.invoke("set-content-protection", enabled),
  loginSucceeded: () => ipcRenderer.invoke("login-succeeded"),
  signOut: () => ipcRenderer.invoke("sign-out"),
  minimize: () => ipcRenderer.invoke("minimize"),
  close: () => ipcRenderer.invoke("close"),
  openExternal: (url) => ipcRenderer.invoke("open-external", url),
  captureScreen: () => ipcRenderer.invoke("capture-screen"),
  requestMicAccess: () => ipcRenderer.invoke("request-mic-access"),
  openAssessment: () => ipcRenderer.invoke("open-assessment"),
});
