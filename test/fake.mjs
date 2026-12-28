/** 用假后台打开真界面，只给 ui.mjs 用。界面发来的操作原样记到标准输出 */
import { app, BrowserWindow, ipcMain } from "electron";
import { fileURLToPath } from "node:url";

const APP = fileURLToPath(new URL("..", import.meta.url));
app.setPath("userData", process.env.UI_TEST_DATA);
const now = Date.now();
const ago = (minutes) => now - minutes * 60_000;
const stages = (...all) => all.map(([state, note = ""]) => ({ state, note }));
const base = { repo: "o/web", url: "https://github.com/o/web/issues/1", hints: [], models: [], writers: [], commands: [], events: [], since: ago(20), machine: { name: "一号机", mine: true } };
const report = "先减后折还是先折后减？\n\n1. 先减：贵 3 元\n2. 先折";
const claim = { kind: "claim", title: "开始处理", text: "由 一号机 处理", at: ago(20) };
let cards = [
  { ...base, ref: "issue:1", number: 1, title: "优惠券叠加", column: "attention", step: "有问题要你决定", todo: "评论说明怎么定", report, stages: stages(["stopped", "停下了"], ["todo"], ["todo"], ["todo"]), events: [{ kind: "ask", title: "开发", text: "有问题要你决定", at: ago(3), report, session: "s1" }, claim], commands: ["continue", "release", "close"] },
  { ...base, ref: "issue:2", number: 2, title: "登录提示", column: "working", step: "审核 1/2", pr: { number: 12, url: "https://github.com/o/web/pull/12" }, models: ["opus"], hints: ["有人在会话里操作"], stages: stages(["done"], ["done"], ["now", "1/2"], ["todo"]), events: [{ kind: "running", title: "a 审核中", text: "opus", at: ago(1), session: "s2" }, claim], commands: ["release", "stop"], writers: [{ id: "w1", title: "开发", model: "sonnet", current: true }, { id: "w2", title: "返工", model: "opus", current: false }] },
  { ...base, ref: "issue:5", number: 5, title: "导出报表", column: "working", step: "开发", quota: true, hints: ["模型额度用完，预计 15:02 自动续跑"], stages: stages(["now", "开发中"], ["todo"], ["todo"], ["todo"]), events: [{ kind: "ask", title: "开发（额度用完）", text: "模型额度用完，预计 15:02 自动续跑 · opus", at: ago(2), session: "s5", quotaResume: true }, claim], commands: ["release", "close"] },
  { ...base, ref: "issue:3", number: 3, title: "按销量排序", column: "queued", step: "等 #2 做完", stages: stages(["todo"], ["todo"], ["todo"], ["todo"]), commands: ["unqueue"] },
  { ...base, ref: "issue:4", number: 4, title: "占位图", column: "done", step: "等合并", until: ago(5), pr: { number: 14, url: "https://github.com/o/web/pull/14" }, hints: ["先合并 #2 的 PR"], stages: stages(["done"], ["done"], ["done"], ["now", "等你合并"]), events: [claim], commands: ["continue"] },
];
const job = { repo: "o/web", model: "claude/opus", days: [0, 1, 2, 3, 4, 5, 6], time: "03:00", timezone: "Asia/Taipei", enabled: true };
const jobs = [
  { ...job, id: "qa", name: "每日 QA", issue: 21, next: now + 3_600_000, last: { status: "failed", text: "失败", by: "一号机", at: ago(600), report: "主分支编译失败，无法启动全栈环境。\n\n已创建缺陷单 #1139。" }, canRun: true },
  { ...job, id: "rules", name: "整理审核规则", enabled: false, issue: 22, workspaceId: "p1", last: { status: "running", text: "正在跑", by: "一号机", at: ago(2), startedAt: ago(2) }, canRun: false },
];
const agent = { model: "claude/opus", thinking: "high" };
let team = {
  pause: "off", trunk: "main", dev: { ...agent, timeoutMinutes: 60 }, requireCi: true, ciGraceMinutes: 30, fixConflicts: true, fixAttempts: 5, reviewers: [{ id: "a", model: "gone/x", timeoutMinutes: 60 }], reviewInParallel: true,
  rework: { enabled: true, rows: [{ session: "original" }, { session: "new", agent }], timeoutMinutes: 60 }, retries: 1, asks: 3, archive: true,
  jobs: [{ id: "qa", name: "每日 QA", enabled: true, days: job.days, time: "03:00", timezone: job.timezone, skipUnchanged: true, prompt: "巡检 {{repo}}", timeoutMinutes: 60, issue: 21, since: 1, ...agent }],
};
let settings = { tool: "alma", notify: true, machine: { name: "一号机", total: 2, pause: "off", projects: [{ repo: "o/web", dir: "/code/web", issue: 9, jobs: true, mode: "on" }] } };
let quotas = [{ account: "claude", until: now + 3_600_000 }];
let revision = 1;
let conflict = false;
let window;

const reads = {
  state: () => ({ settings, hostname: "电脑", tool: { connected: true }, board: { readAt: now, used: 1, total: 2, projects: [{ repo: "o/web", pause: team.pause, used: 1 }], cards, jobs, quotas }, problems: [], log: [{ at: now, message: "记录一条" }] }),
  readTeam: () => ({ status: "ready", revision: String(revision), values: team }),
  models: () => [{ value: "claude", label: "Claude", state: "ready", modes: [], models: [{ value: "opus", label: "Opus", preferred: true, thinking: [{ value: "high", label: "high" }] }, { value: "sonnet", label: "Sonnet", preferred: false, thinking: [] }] }],
  loginItem: () => undefined,
};
const writes = {
  saveTeam: (_repo, _revision, values) => {
    if (conflict) return { status: "conflict" };
    team = values;
    // 全部暂停一次流程后，假装别人也改了
    conflict = team.pause === "all";
    return { status: "saved", revision: String(++revision), values };
  },
  saveSettings: (next) => { settings = next; },
  answer: (_repo, ref) => { cards = cards.map((c) => (c.ref === ref ? { ...c, column: "queued", step: "等名额，继续处理", commands: ["unqueue"] } : c)); },
  setTaskPaused: (_repo, ref, paused) => {
    cards = cards.map((c) => (c.ref === ref ? { ...c, paused: paused || undefined, hints: paused ? [...c.hints.filter((h) => h !== "已暂停"), "已暂停"] : c.hints.filter((h) => h !== "已暂停") } : c));
  },
  resumeQuota: (_repo, ref, session) => {
    cards = cards.map((c) => {
      if (c.ref !== ref) return c;
      const events = c.events.map((e) => (e.session === session ? { ...e, kind: "running", title: "开发中", text: "opus", quotaResume: undefined } : e));
      const stillQuota = events.some((e) => e.quotaResume);
      return { ...c, quota: stillQuota || undefined, events, hints: stillQuota ? c.hints : c.hints.filter((h) => !h.startsWith("模型额度用完")) };
    });
  },
  clearQuota: (account) => {
    quotas = quotas.filter((q) => q.account !== account);
  },
  command: () => { throw new Error("这张单刚刚变了"); },
};
ipcMain.handle("api", (_event, name, args) => {
  try {
    if (reads[name]) return { ok: true, value: reads[name](...args) };
    console.log(`CALL ${JSON.stringify([name, ...args])}`);
    const value = writes[name]?.(...args);
    window.webContents.send("changed");
    return { ok: true, value };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});
void app.whenReady().then(() => {
  window = new BrowserWindow({ width: 1120, height: 780, titleBarStyle: "hiddenInset", webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: `${APP}/electron/preload.cjs` } });
  void window.loadFile(`${APP}/dist/index.html`);
});
