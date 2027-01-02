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
  { ...base, ref: "issue:6", number: 6, title: "按钮间距偏大", column: "attention", step: "待分诊拍板：P2 · 体验 / P2 问题", todo: "确认是否进入开发队列修复，或标记跳过不修", report: "偏离设计稿 4px，建议人工拍板。", machine: undefined, bug: { severity: "p2" }, stages: stages(["stopped", "待拍板"], ["todo"], ["todo"], ["todo"]), events: [{ kind: "ask", title: "Bug 自动分诊 · P2", text: "体验 / P2 问题", at: ago(2), report: "偏离设计稿 4px，建议人工拍板。" }], commands: ["approve", "skip", "retriage", "close"], triage: { state: "pending", severity: "p2", decision: "ask", reason: "体验 / P2 问题", report: "偏离设计稿 4px，建议人工拍板。" } },
  { ...base, ref: "issue:7", number: 7, title: "连点十次控制台警告", column: "skipped", step: "已跳过不修（Low）", report: "极端非正常操作且无业务影响。", machine: undefined, bug: { severity: "low" }, stages: stages(["todo", "已跳过"], ["todo"], ["todo"], ["todo"]), events: [{ kind: "work", title: "Bug 自动分诊 · 跳过（Low）", text: "判定为低性价比或无需自动修复，已沉淀为拒修判例", at: ago(15), report: "极端非正常操作且无业务影响。" }], commands: ["approve", "retriage"], triage: { state: "skipped", severity: "low", decision: "skip", report: "极端非正常操作且无业务影响。" } },
  { ...base, ref: "issue:2", number: 2, title: "登录提示", column: "working", step: "审核 1/2", pr: { number: 12, url: "https://github.com/o/web/pull/12" }, models: ["opus"], hints: ["有人在会话里操作"], stages: stages(["done"], ["done"], ["now", "1/2"], ["todo"]), events: [{ kind: "running", title: "a 审核中", text: "opus", at: ago(1), session: "s2" }, claim], commands: ["release", "stop"], writers: [{ id: "w1", title: "开发", model: "sonnet", current: true }, { id: "w2", title: "返工", model: "opus", current: false }] },
  { ...base, ref: "issue:5", number: 5, title: "导出报表", column: "working", step: "开发", quota: true, hints: ["模型额度用完，预计 15:02 自动续跑"], stages: stages(["now", "开发中"], ["todo"], ["todo"], ["todo"]), events: [{ kind: "ask", title: "开发（额度用完）", text: "模型额度用完，预计 15:02 自动续跑 · opus", at: ago(2), session: "s5", quotaResume: true }, claim], commands: ["release", "close"] },
  { ...base, ref: "issue:3", number: 3, title: "按销量排序", column: "queued", step: "等 #2 做完", since: ago(25), queueRank: 3, stages: stages(["todo"], ["todo"], ["todo"], ["todo"]), commands: ["unqueue"] },
  { ...base, ref: "issue:8", number: 8, title: "提交表单白屏崩溃", column: "queued", step: "自动放行 P0 · 等名额", since: ago(5), queueRank: 2, machine: undefined, bug: { severity: "p0", auto: true }, stages: stages(["todo"], ["todo"], ["todo"], ["todo"]), commands: ["unqueue"], triage: { state: "queued", severity: "p0", decision: "queue", report: "主干核实必现空指针崩溃，改动仅 1 文件。" } },
  { ...base, ref: "issue:4", number: 4, title: "占位图", column: "done", step: "等合并", until: ago(5), pr: { number: 14, url: "https://github.com/o/web/pull/14" }, hints: ["先合并 #2 的 PR"], stages: stages(["done"], ["done"], ["done"], ["now", "等你合并"]), events: [claim], commands: ["continue"] },
];
const job = { repo: "o/web", model: "claude/opus", days: [0, 1, 2, 3, 4, 5, 6], time: "03:00", timezone: "Asia/Taipei", enabled: true };
const jobs = [
  { ...job, id: "qa", name: "每日 QA", issue: 21, next: now + 3_600_000, last: { status: "failed", text: "失败", by: "一号机", at: ago(600), report: "主分支编译失败，无法启动全栈环境。\n\n已创建缺陷单 #1139。" }, canRun: true },
  { ...job, id: "rules", name: "整理审核规则", enabled: false, issue: 22, workspaceId: "p1", last: { status: "running", text: "正在跑", by: "一号机", at: ago(2), startedAt: ago(2) }, canRun: false },
];
const agent = { model: "claude/opus", thinking: "high" };
let team = {
  pause: "off", trunk: "main", inactiveDevs: [], devHistory: [], reviewScope: "incremental", dev: { ...agent, timeoutMinutes: 60 }, requireCi: true, ciGraceMinutes: 30, fixConflicts: true, fixAttempts: 5, reviewEnabled: true, reviewers: [{ id: "a", paused: false, model: "gone/x", timeoutMinutes: 60 }], reviewInParallel: true,
  rework: { enabled: true, rows: [{ session: "original" }, { session: "new", agent }], timeoutMinutes: 60 }, retries: 1, asks: 3, archive: true,
  triage: { mode: "off", batchSize: 20, labels: ["auto:qa", "auto:bug"], dailyLimit: 3, timezone: "Asia/Shanghai", agent, timeoutMinutes: 30 },
  jobs: [{ id: "qa", name: "每日 QA", enabled: true, days: job.days, time: "03:00", timezone: job.timezone, skipUnchanged: true, prompt: "巡检 {{repo}}", timeoutMinutes: 60, issue: 21, since: 1, ...agent }],
};
let settings = { tool: "alma", notify: true, machine: { name: "一号机", total: 2, pause: "off", projects: [{ repo: "o/web", dir: "/code/web", issue: 9, jobs: true, triage: true, mode: "on" }] } };
let worktrees = [
  { id: "wt-done", repo: "o/web", kind: "task", ref: "issue:4", number: 4, title: "占位图", url: "https://github.com/o/web/issues/4", pr: { number: 14, url: "https://github.com/o/web/pull/14" }, branch: "auto/issue-4", dir: "/worktrees/auto-issue-4", stage: "done", stageLabel: "可以合并", hasRunningSession: false, running: false, beforeMergeable: false, uncommitted: false, unpushed: false, sessions: 1, inBoard: true },
  { id: "wt-att", repo: "o/web", kind: "task", ref: "issue:1", number: 1, title: "优惠券叠加", url: "https://github.com/o/web/issues/1", branch: "auto/issue-1", dir: "/worktrees/auto-issue-1", stage: "attention", stageLabel: "等答复", hasRunningSession: false, running: false, beforeMergeable: true, uncommitted: false, unpushed: true, sessions: 1, inBoard: true },
  { id: "wt-dirty", repo: "o/web", kind: "task", ref: "issue:9", number: 9, title: "本地未提交单", url: "https://github.com/o/web/issues/9", branch: "auto/issue-9", dir: "/worktrees/auto-issue-9", stage: "ended", stageLabel: "已结束", hasRunningSession: false, running: false, beforeMergeable: false, uncommitted: true, unpushed: false, sessions: 0, inBoard: false },
  { id: "wt-run", repo: "o/web", kind: "task", ref: "issue:2", number: 2, title: "登录提示", url: "https://github.com/o/web/issues/2", pr: { number: 12, url: "https://github.com/o/web/pull/12" }, branch: "auto/issue-2", dir: "/worktrees/auto-issue-2", stage: "running", stageLabel: "检查中", hasRunningSession: true, running: true, beforeMergeable: true, uncommitted: false, unpushed: false, sessions: 2, inBoard: true },
];
let quotas = [{ account: "claude", until: now + 3_600_000 }];
let revision = 1;
let conflict = false;
let window;

const reads = {
  state: () => ({ settings, hostname: "电脑", tool: { connected: true }, board: { readAt: now, used: 1, total: 2, projects: [{ repo: "o/web", pause: team.pause, used: 1 }], cards, jobs, quotas }, worktreeCount: worktrees.length, problems: [], log: [{ at: now, message: "记录一条" }] }),
  readTeam: () => ({ status: "ready", revision: String(revision), values: team }),
  models: () => [{ value: "claude", label: "Claude", state: "ready", modes: [], models: [{ value: "opus", label: "Opus", preferred: true, thinking: [{ value: "high", label: "high" }] }, { value: "sonnet", label: "Sonnet", preferred: false, thinking: [] }] }],
  worktrees: () => worktrees,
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
  removeWorktree: (id) => {
    worktrees = worktrees.filter((w) => w.id !== id);
  },
  pickFolder: () => "/code/web-renamed",
  setProjectDir: (repo, dir) => {
    settings = { ...settings, machine: { ...settings.machine, projects: settings.machine.projects.map((p) => (p.repo === repo ? { ...p, dir } : p)) } };
  },
  pickScript: () => 'sh "$FOREMAN_REPO_DIR/scripts/setup-worktree.sh"',
  command: (_repo, ref, cmd) => {
    if (cmd === "approve") {
      cards = cards.map((c) => (c.ref === ref ? { ...c, column: "queued", step: "等名额", commands: ["unqueue"], triage: undefined } : c));
      return;
    }
    if (cmd === "skip") {
      cards = cards.map((c) => (c.ref === ref ? { ...c, column: "skipped", step: "已跳过不修（P2）", commands: ["approve", "retriage"], triage: { ...c.triage, state: "skipped" } } : c));
      return;
    }
    throw new Error("这张单刚刚变了");
  },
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
  window = new BrowserWindow({ width: 1120, height: 780, minWidth: 940, minHeight: 580, titleBarStyle: "hiddenInset", webPreferences: { contextIsolation: true, sandbox: true, backgroundThrottling: false, preload: `${APP}/electron/preload.cjs` } });
  void window.loadFile(`${APP}/dist/index.html`);
});
