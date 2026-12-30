/** Electron 主进程：开窗口、托盘和通知，把界面的请求转给后台 */
import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, Notification, powerMonitor, shell, Tray, type MenuItemConstructorOptions } from "electron";
import { execFile } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Desktop } from "../server/desktop.ts";
import { formatPickedScript } from "../server/sessions/hook.ts";
import type { Card } from "../shared/board.ts";
import { API, type Api, type Reply } from "../shared/desktop.ts";
import type { PauseMode } from "../shared/settings.ts";

const MAC = process.platform === "darwin";
const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PAGE = join(ROOT, "dist", "index.html");
const APP_ICON = join(ROOT, "assets", "icon.png");
const dataDir = process.env["FOREMAN_HOME"] ?? join(homedir(), ".foreman");

let window: BrowserWindow | undefined;
let tray: Tray | undefined;
let host: Desktop;
let quitting = false;
/** 已经通知过的待处理单子；第一次读到的不通知 */
let known: Set<string> | undefined;

// 每个数据目录各开各的；同一个目录只能开一个，否则会被当成两台机器
// Windows 没有它就不显示通知，要和安装包的 appId 一样
app.setAppUserModelId("io.github.bamboomoon.foreman");
app.setPath("userData", join(dataDir, "electron"));
if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on("second-instance", () => show());
  app.on("activate", () => show());
  app.on("window-all-closed", () => {});
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    void quit();
  });
  void app.whenReady().then(main);
}

async function main(): Promise<void> {
  if (MAC && !app.isPackaged) app.dock?.setIcon(APP_ICON);
  await loadPath();
  host = new Desktop({ dataDir, changed: () => void changed() });
  serve();
  tray = new Tray(trayIcon());
  tray.setToolTip("Foreman");
  if (!MAC) tray.on("click", () => show());
  await changed();
  host.start();
  powerMonitor.on("resume", () => void host.tick());
  const hidden = MAC ? app.getLoginItemSettings().wasOpenedAtLogin : process.argv.includes("--hidden");
  if (!hidden) show();
}

/** 从程序坞启动时没有终端里的 PATH，找不到 gh 和 git */
async function loadPath(): Promise<void> {
  if (!MAC || process.env["TERM"]) return;
  try {
    const { stdout } = await promisify(execFile)(process.env["SHELL"] ?? "/bin/zsh", ["-ilc", "/usr/bin/env"], { timeout: 5000 });
    const path = /^PATH=(.+)$/m.exec(stdout)?.[1];
    if (path) process.env["PATH"] = path;
  } catch (error) {
    console.error("读不到登录 shell 的 PATH", error);
  }
}

function show(at?: { repo: string; ref: string }): void {
  if (!app.isReady()) return;
  if (!window) {
    window = new BrowserWindow({
      width: 1120, height: 780, minWidth: 940, minHeight: 580,
      autoHideMenuBar: true,
      titleBarStyle: MAC ? "hiddenInset" : "default",
      ...(!MAC && { icon: APP_ICON }),
      webPreferences: { contextIsolation: true, sandbox: true, preload: join(ROOT, "electron", "preload.cjs") },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event) => event.preventDefault());
    window.on("closed", () => (window = undefined));
    void window.loadFile(PAGE);
  }
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (!at) return;
  const { webContents } = window;
  if (webContents.isLoading()) webContents.once("did-finish-load", () => webContents.send("open", at));
  else webContents.send("open", at);
}

// ---- 界面的请求 ----

function serve(): void {
  const shellApi: Pick<Api, "openSession" | "openWorkspace" | "openFolder" | "openExternal" | "pickFolder" | "pickScript" | "loginItem" | "setLoginItem"> = {
    openSession: async (session) => shell.openExternal(await host.sessionLink(session)),
    openWorkspace: async (place) => shell.openExternal(await host.workspaceLink(place)),
    openFolder: async (dir) => {
      if (!(await host.isKnownFolder(dir))) throw new Error("只能打开 Foreman 管理的目录");
      const error = await shell.openPath(dir);
      if (error) throw new Error(`打不开目录：${error}`);
    },
    openExternal: async (url) => {
      if (new URL(url).protocol !== "https:") throw new Error("只能打开 https 链接");
      await shell.openExternal(url);
    },
    pickFolder: async () => {
      const { filePaths } = await dialog.showOpenDialog(window!, { properties: ["openDirectory"], buttonLabel: "选这个目录" });
      return filePaths[0];
    },
    pickScript: async (repo) => {
      const repoDir = host.projectDir(repo);
      const { filePaths } = await dialog.showOpenDialog(window!, {
        defaultPath: repoDir,
        properties: ["openFile"],
        buttonLabel: "选这个脚本",
      });
      const picked = filePaths[0];
      return picked ? formatPickedScript(picked, repoDir) : undefined;
    },
    // 没打包时登记的会是 Electron 自己
    loginItem: async () => (app.isPackaged ? app.getLoginItemSettings({ args: ["--hidden"] }).openAtLogin : undefined),
    setLoginItem: async (openAtLogin) => app.setLoginItemSettings({ openAtLogin, args: ["--hidden"] }),
  };
  ipcMain.handle("api", async (event, name: keyof Api, args: unknown[]): Promise<Reply> => {
    try {
      if (event.senderFrame !== window?.webContents.mainFrame || !API.includes(name)) throw new Error("不认识的请求");
      const target = (name in shellApi ? shellApi : host) as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      return { ok: true, value: await target[name]!(...args) };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
}

// ---- 托盘和通知 ----

function trayIcon() {
  const icon = nativeImage.createFromPath(join(ROOT, "electron", MAC ? "trayTemplate.png" : "tray.png"));
  if (MAC) icon.setTemplateImage(true);
  return icon;
}

const keyOf = (card: Card) => `${card.repo} ${card.ref}`;

async function changed(): Promise<void> {
  const { board, settings, tool } = await host.state();
  if (window && !window.isDestroyed()) window.webContents.send("changed");
  const waiting = board.cards.filter((c) => c.column === "attention" && c.plan === undefined);
  if (board.readAt) {
    if (known && settings.notify) for (const card of waiting) if (!known.has(keyOf(card))) notify(card);
    known = new Set(waiting.map(keyOf));
  }
  const { pause } = settings.machine;
  const setPause = (next: PauseMode) => () =>
    void host.saveSettings({ ...settings, machine: { ...settings.machine, pause: next } }).catch((e: unknown) => dialog.showErrorBox("没保存成功", String(e)));
  const pauseItems: MenuItemConstructorOptions[] = pause === "off"
    ? [
      { label: "暂停（不接新单）", click: setPause("drain") },
      { label: "全部暂停", click: setPause("all") },
    ]
    : pause === "drain"
      ? [
        { label: "恢复本机（当前不接新单）", click: setPause("off") },
        { label: "切换为全部暂停", click: setPause("all") },
      ]
      : [
        { label: "恢复本机（当前已暂停）", click: setPause("off") },
        { label: "切换为不接新单", click: setPause("drain") },
      ];
  const items: MenuItemConstructorOptions[] = [
    { label: tool.error !== undefined ? "编程工具没连上" : waiting.length ? `${waiting.length} 张待你处理` : "没有要你处理的", enabled: false },
    ...waiting.slice(0, 10).map((c): MenuItemConstructorOptions => ({ label: `#${c.number} ${c.title}`.slice(0, 60), click: () => show({ repo: c.repo, ref: c.ref }) })),
    { type: "separator" },
    { label: "打开 Foreman", click: () => show() },
    ...pauseItems,
    { type: "separator" },
    { label: "退出", click: () => app.quit() },
  ];
  tray?.setContextMenu(Menu.buildFromTemplate(items));
  if (MAC) tray?.setTitle(waiting.length ? ` ${waiting.length}` : "");
}

function notify(card: Card): void {
  const note = new Notification({ title: `#${card.number} ${card.title}`, body: [card.step, card.todo].filter(Boolean).join("，") });
  note.on("click", () => show({ repo: card.repo, ref: card.ref }));
  note.show();
}

async function quit(): Promise<void> {
  const running = host ? (await host.state()).board.cards.filter((c) => c.models.length) : [];
  if (running.length) {
    const { response } = await dialog.showMessageBox({
      type: "question", buttons: ["退出", "取消"], defaultId: 1, cancelId: 1,
      message: `${running.map((c) => `#${c.number}`).join("、")} 还在跑，要退出吗？`,
      detail: "会话会在编程工具里跑完，但退出后不会再往下走，也不会接新单。只想关窗口的话，直接关掉就行。",
    });
    if (response !== 0) return;
  }
  quitting = true;
  // 等手上这一步写完，最多等 10 秒
  if (host) await Promise.race([host.stop(), new Promise((r) => setTimeout(r, 10_000))]);
  app.quit();
}
