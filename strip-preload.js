const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("stripAPI", {
  onState: (cb) => ipcRenderer.on("state", (_e, s) => cb(s)),
  onIconChanged: (cb) => ipcRenderer.on("icon-changed", () => cb()),
  baseIcon: () => ipcRenderer.invoke("base-icon"),
  sendTrayIcon: (dataUrl) => ipcRenderer.send("tray-icon", dataUrl),
  select: (account) => ipcRenderer.send("strip:select", account),
});
