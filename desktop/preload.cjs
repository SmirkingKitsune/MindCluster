const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("mind", {
  invoke: (method, payload) => ipcRenderer.invoke("operator", method, payload),
  listen: (callback) => {
    const fn = (_, stream, delta) => callback(stream, delta);
    ipcRenderer.on("token", fn);
    return () => ipcRenderer.removeListener("token", fn);
  },
});
