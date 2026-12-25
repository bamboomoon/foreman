/** 界面只能通过这里找主进程 */
const { contextBridge, ipcRenderer } = require("electron");

const on = (channel) => (listener) => {
  const handler = (_event, value) => listener(value);
  ipcRenderer.on(channel, handler);
  return () => ipcRenderer.off(channel, handler);
};
contextBridge.exposeInMainWorld("foreman", {
  call: (name, args) => ipcRenderer.invoke("api", name, args),
  onChanged: on("changed"),
  onOpen: on("open"),
});
