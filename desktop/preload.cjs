const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("mind", {
  invoke: (method, payload) => ipcRenderer.invoke("operator", method, payload),
  listen: (callback) => {
    // The stream, a piece of it, what the piece is and the output item it's from.
    const fn = (_, ...piece) => callback(...piece);
    ipcRenderer.on("token", fn);
    return () => ipcRenderer.removeListener("token", fn);
  },
});
