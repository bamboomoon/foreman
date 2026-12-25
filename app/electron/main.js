/** 现在只负责开窗口，后台调度接上后也跑在这里 */
import { app, BrowserWindow, shell } from "electron";
import { fileURLToPath } from "node:url";

const PAGE = fileURLToPath(new URL("../dist/index.html", import.meta.url));

function open() {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 960,
    minHeight: 600,
    titleBarStyle: process.platform === "darwin" ? "hiddenInset" : "default",
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  // 外部链接一律用系统浏览器打开
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) void shell.openExternal(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  void window.loadFile(PAGE);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window) window.focus();
    else open();
  });
  app.on("activate", () => BrowserWindow.getAllWindows().length || open());
  app.on("window-all-closed", () => {});
  void app.whenReady().then(open);
}
