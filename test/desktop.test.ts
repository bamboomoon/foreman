import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { Desktop, type DesktopOptions } from "../server/desktop.ts";
import type { Forge } from "../server/forge/forge.ts";
import { parseTeam, renderTeam } from "../server/team.ts";
import type { Tool } from "../server/tools/tool.ts";
import type { DesktopSettings } from "../shared/desktop.ts";
import { teamSchema } from "../shared/settings.ts";

const MODEL = { model: "claude/opus" };
const team = teamSchema.parse({ dev: MODEL, reviewers: [], rework: { rows: [{ session: "original" }] } });
const no = (): never => assert.fail("不该用到");

describe("客户端后台", () => {
  let root: string;
  let dataDir: string;
  let repo: string;
  let bodies: Map<number, string>;
  let down: boolean;
  let reads: number;
  let places: string[];
  const opened: string[] = [];
  const made: Desktop[] = [];

  const tool: Tool = {
    models: async () => [{ value: "claude", label: "Claude", state: "ready", modes: [], models: [{ value: "opus", label: "Opus", preferred: true, thinking: [] }] }],
    link: (id) => `alma://thread/${id}`,
    places: async () => {
      if (down) throw new Error("连不上 Alma");
      return places.map((id) => ({ id, dir: "" }));
    },
    sessions: async () => [], entries: async () => [], open: no, archive: no, start: no, send: no, stop: no,
  };
  const forge = {
    words: { platform: "GitHub", cli: "gh", pr: "PR" },
    prepare: async () => {},
    list: async () => (reads++, []),
    inspect: async () => ({ trunk: "main", problems: [] }),
    issueBody: async (n: number) => bodies.get(n) ?? "别的内容",
    setIssueBody: async (n: number, body: string) => void bodies.set(n, body),
    createIssue: async (_title: string, body: string) => (bodies.set(5, body), 5),
    runClaims: async () => [],
  } as unknown as Forge;
  const host = (extra: Partial<DesktopOptions> = {}) => {
    const d = new Desktop({ dataDir, forge: () => forge, open: async (kind) => (opened.push(kind), { tool, close: async () => {} }), ...extra });
    made.push(d);
    return d;
  };
  const settingsOf = async (d: Desktop) => structuredClone((await d.state()).settings);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "foreman-desktop-test-"));
    dataDir = join(root, "data");
    repo = join(root, "repo");
    execFileSync("git", ["init", "-q", repo]);
    execFileSync("git", ["-C", repo, "remote", "add", "origin", "https://github.com/o/r.git"]);
    [bodies, down, reads, places] = [new Map(), false, 0, []];
    opened.length = 0;
  });
  afterEach(async () => {
    await Promise.all(made.splice(0).map((d) => d.stop()));
    rmSync(root, { recursive: true, force: true });
  });

  it("设置存盘后重开还在，机器编号不变", async () => {
    const a = host();
    const next = await settingsOf(a);
    next.machine.name = "一号机";
    next.machine.total = 3;
    await a.saveSettings(next);
    const id = readFileSync(join(dataDir, "machine-id"), "utf8");
    assert.deepEqual((await host().state()).settings, next);
    assert.equal(readFileSync(join(dataDir, "machine-id"), "utf8"), id);
  });
  it("不合规的设置不存", async () => {
    const d = host();
    const next = await settingsOf(d);
    await assert.rejects(d.saveSettings({ ...next, machine: { ...next.machine, total: 0 } }));
    assert.equal((await d.state()).settings.machine.total, 2);
  });
  it("设置文件坏了就停着，不用默认值盖掉", async () => {
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "settings.json"), "{坏的");
    const d = host();
    await d.tick();
    const state = await d.state();
    assert.match(state.broken!, /读不出来/);
    assert.deepEqual(opened, []);
    await assert.rejects(d.saveSettings(state.settings), /读不出来/);
    assert.equal(readFileSync(join(dataDir, "settings.json"), "utf8"), "{坏的");
  });
  it("添加项目、建设置 Issue、改团队设置、启用", async () => {
    const d = host();
    assert.deepEqual(await d.addProject(repo), { repo: "o/r" });
    await assert.rejects(d.addProject(repo), /只能加一次/);
    await assert.rejects(d.setMode("o/r", "on"), /设置 Issue/);
    assert.deepEqual(await d.createIssue("o/r"), { issue: 5 });
    await assert.rejects(d.setMode("o/r", "on"), /本机没有模型 antigravity/);
    const before = await d.readTeam("o/r");
    assert.equal((await d.saveTeam("o/r", before.revision, team)).status, "saved");
    assert.deepEqual(parseTeam(bodies.get(5)!).status, "ready");
    assert.equal((await d.saveTeam("o/r", before.revision, team)).status, "conflict");
    await d.setMode("o/r", "on");
    const { mode, issue } = (await d.state()).settings.machine.projects[0]!;
    assert.deepEqual([mode, issue], ["on", 5]);
  });
  it("代码目录移动后可更换为同一仓库的新目录，目录不对时拒绝", async () => {
    const d = host();
    await d.addProject(repo);
    bodies.set(8, renderTeam(team));
    await d.useIssue("o/r", 8);
    await d.setMode("o/r", "on");

    const moved = join(root, "repo-renamed");
    execFileSync("git", ["init", "-q", moved]);
    execFileSync("git", ["-C", moved, "remote", "add", "origin", "https://github.com/o/r.git"]);
    const other = join(root, "other-repo");
    execFileSync("git", ["init", "-q", other]);
    execFileSync("git", ["-C", other, "remote", "add", "origin", "https://github.com/o/other.git"]);
    const plain = join(root, "plain-dir");
    mkdirSync(plain);

    // 原目录消失后，tick 会把问题挂到 state.problems
    rmSync(repo, { recursive: true, force: true });
    await d.tick();
    assert.match((await d.state()).problems[0]?.message ?? "", /本机没有这个目录/);

    await assert.rejects(d.setProjectDir("o/r", join(root, "missing")), /本机没有这个目录/);
    await assert.rejects(d.setProjectDir("o/r", plain), /不是 git 仓库/);
    await assert.rejects(d.setProjectDir("o/r", other), /不是 o\/r/);
    assert.equal((await d.state()).settings.machine.projects[0]!.dir, repo);

    await d.setProjectDir("o/r", moved);
    assert.equal((await d.state()).settings.machine.projects[0]!.dir, moved);
    assert.deepEqual((await d.state()).problems, []);
  });
  it("只认真正的设置 Issue", async () => {
    const d = host();
    await d.addProject(repo);
    await assert.rejects(d.useIssue("o/r", 9), /不是 Foreman 的设置 Issue/);
    bodies.set(8, renderTeam(team));
    await d.useIssue("o/r", 8);
    assert.equal((await d.state()).settings.machine.projects[0]!.issue, 8);
  });
  it("启用项目时只检查未暂停审核者的主备模型", async () => {
    const d = host();
    await d.addProject(repo);
    const values = teamSchema.parse({
      ...team, reviewEnabled: true,
      reviewers: [
        { id: "a", model: "gone/x", fallback: { model: "gone/y" }, paused: true },
        { id: "b", ...MODEL },
      ],
    });
    bodies.set(8, renderTeam(values));
    await d.useIssue("o/r", 8);
    await d.setMode("o/r", "on");
    await d.setMode("o/r", "off");
    values.reviewers[1]!.fallback = { model: "gone/z" };
    bodies.set(8, renderTeam(values));
    await assert.rejects(d.setMode("o/r", "on"), /本机没有模型 gone\/z/);
  });
  it("关闭自动审核时跳过审核者模型检查，且保留审核者配置", async () => {
    const d = host();
    await d.addProject(repo);
    const withMissingReviewer = teamSchema.parse({
      dev: MODEL,
      reviewEnabled: true,
      reviewers: [{ id: "r1", model: "gone/x", fallback: { model: "gone/y", prompt: "备用 {{task}}" }, prompt: "主审 {{task}}", timeoutMinutes: 60 }],
      rework: { rows: [{ session: "original" }] },
    });
    bodies.set(8, renderTeam(withMissingReviewer));
    await d.useIssue("o/r", 8);
    await assert.rejects(d.setMode("o/r", "on"), /本机没有模型 gone\/x/);

    const loaded = await d.readTeam("o/r");
    assert.equal(loaded.status, "ready");
    const saved = await d.saveTeam("o/r", loaded.revision, { ...loaded.values, reviewEnabled: false });
    assert.equal(saved.status, "saved");
    await d.setMode("o/r", "on");
    assert.equal((await d.state()).settings.machine.projects[0]!.mode, "on");

    const after = await d.readTeam("o/r");
    assert.equal(after.status, "ready");
    assert.equal(after.values.reviewEnabled, false);
    assert.deepEqual(after.values.reviewers, withMissingReviewer.reviewers);
  });
  it("编程工具连不上时不读平台，写明原因；恢复后重新连上接着走", async () => {
    const d = host();
    await d.addProject(repo);
    await d.setMode("o/r", "dry");
    await d.tick();
    down = true;
    const [before, connected] = [reads, opened.length];
    await d.tick();
    assert.deepEqual((await d.state()).tool, { connected: false, error: "连不上 Alma" });
    assert.equal(reads, before);
    down = false;
    await d.tick();
    assert.deepEqual((await d.state()).tool, { connected: true });
    assert.ok(reads > before);
    assert.ok(opened.length > connected);
  });
  it("工作树还在时不能换工具，被人删掉后可以", async () => {
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "records.json"), JSON.stringify({ version: 1, scanned: [], places: [{ project: "o/r", branch: "auto/issue-1", id: "w1", ref: "issue:1" }], sessions: {}, sent: {} }));
    places = ["w1"];
    const d = host();
    await d.tick();
    const next: DesktopSettings = { ...(await settingsOf(d)), tool: "paseo" };
    await assert.rejects(d.saveSettings(next), /auto\/issue-1/);
    places = [];
    await d.saveSettings(next);
    await d.tick();
    assert.equal(opened.at(-1), "paseo");
  });
  it("打开工作区时跳到最近用的会话", async () => {
    const at = (id: string, updatedAt: number) => ({ id, title: "", model: "", running: false, createdAt: 1, updatedAt, version: "1" });
    let list = [at("旧", 1), at("新", 2)];
    const d = host({ open: async () => ({ tool: { ...tool, sessions: async () => list }, close: async () => {} }) });
    assert.equal(await d.workspaceLink("w"), "alma://thread/新");
    list = [];
    await assert.rejects(d.workspaceLink("w"), /没有会话/);
  });
  it("会话一结束就再走一轮", async () => {
    mkdirSync(dataDir);
    writeFileSync(join(dataDir, "records.json"), JSON.stringify({ version: 1, scanned: ["o/r"], places: [{ project: "o/r", branch: "b", id: "w1", ref: "issue:1" }], sessions: {}, sent: {} }));
    places = ["w1"];
    let running = true;
    const session = () => ({ id: "s", title: "", model: "", running, createdAt: 1, updatedAt: 1, version: "1" });
    let changes = 0;
    const d = host({ interval: 1e6, watchInterval: 10, changed: () => changes++, open: async () => ({ tool: { ...tool, sessions: async () => [session()] }, close: async () => {} }) });
    d.start();
    const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
    await wait(150);
    const before = changes;
    await wait(100);
    assert.equal(changes, before);
    running = false;
    await wait(150);
    assert.equal(changes, before + 1);
  });

  it("列出每个单子的 worktree 并支持安全删除（保留分支、运行中与未提交禁删、保留单子暂停态）", async () => {
    const sh = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    const remote = join(root, "origin.git");
    sh(root, "init", "--bare", "-b", "main", remote);
    const workRepo = join(root, "work-repo");
    sh(root, "clone", remote, workRepo);
    sh(workRepo, "config", "user.name", "t");
    sh(workRepo, "config", "user.email", "t@example.invalid");
    writeFileSync(join(workRepo, "a.txt"), "init");
    sh(workRepo, "add", "-A");
    sh(workRepo, "commit", "-m", "init");
    sh(workRepo, "push", "origin", "main");

    // 准备 4 个真实 worktree：
    // w-run: 运行中（有运行中会话） -> 禁删
    // w-dirty: 已完成但有未提交改动 -> 禁删
    // w-paused: 未到可合并阶段（已暂停 + 本地未推送提交） -> 可删，保留分支与暂停态
    // w-done: 可以合并（即使工具归档误删分支也要兜底保留） -> 可删，保留分支
    const wtDirs: Record<string, string> = {};
    for (const [id, branch] of [["w-run", "auto/issue-1"], ["w-dirty", "auto/issue-2"], ["w-paused", "auto/issue-3"], ["w-done", "auto/issue-4"]] as const) {
      const dir = join(root, id);
      sh(workRepo, "worktree", "add", "--no-track", "-b", branch, dir, "origin/main");
      wtDirs[id] = dir;
    }
    writeFileSync(join(wtDirs["w-dirty"]!, "dirty.txt"), "uncommitted");
    writeFileSync(join(wtDirs["w-paused"]!, "local.txt"), "unpushed commit");
    sh(wtDirs["w-paused"]!, "add", "-A");
    sh(wtDirs["w-paused"]!, "commit", "-m", "local work");
    const pausedHead = sh(wtDirs["w-paused"]!, "rev-parse", "HEAD");
    const doneHead = sh(wtDirs["w-done"]!, "rev-parse", "HEAD");

    const openPlaces = new Map<string, string>(Object.entries(wtDirs));
    const sessionsByPlace: Record<string, { id: string; title: string; model: string; running: boolean; createdAt: number; updatedAt: number; version: string }[]> = {
      "w-run": [{ id: "s-run", title: "开发", model: "claude/opus", running: true, createdAt: 1, updatedAt: 1, version: "1" }],
      "w-dirty": [],
      "w-paused": [{ id: "s-paused", title: "开发", model: "claude/opus", running: false, createdAt: 1, updatedAt: 1, version: "1" }],
      "w-done": [],
    };
    const wtTool: Tool = {
      ...tool,
      places: async () => [...openPlaces.entries()].map(([id, dir]) => ({ id, dir })),
      sessions: async (id) => sessionsByPlace[id] ?? [],
      archive: async (id) => {
        const dir = openPlaces.get(id)!;
        const branch = sh(dir, "branch", "--show-current");
        sh(workRepo, "worktree", "remove", dir);
        // 模拟个别工具归档时误删本地分支（验证后端兜底保留分支逻辑）
        if (id === "w-done") sh(workRepo, "branch", "-D", branch);
        openPlaces.delete(id);
      },
    };

    mkdirSync(dataDir, { recursive: true });
    const machineId = "m-local";
    writeFileSync(join(dataDir, "machine-id"), machineId);
    writeFileSync(
      join(dataDir, "records.json"),
      JSON.stringify({
        version: 1,
        scanned: ["o/r"],
        places: [
          { project: "o/r", branch: "auto/issue-1", id: "w-run", ref: "issue:1" },
          { project: "o/r", branch: "auto/issue-2", id: "w-dirty", ref: "issue:2" },
          { project: "o/r", branch: "auto/issue-3", id: "w-paused", ref: "issue:3" },
          { project: "o/r", branch: "auto/issue-4", id: "w-done", ref: "issue:4" },
        ],
        sessions: { "s-paused": { key: "issue:3/1/dev/0/0" } },
        sent: {},
        paused: { "o/r/issue:3": 1 },
        quotaCleared: {},
      }),
    );

    const claim = { id: 1, machine: machineId, name: "本机", round: 1, since: 1, at: 1, fresh: true };
    const snaps: Record<string, unknown> = {
      "issue:1": { task: { ref: "issue:1", project: "o/r", issue: { open: true, labels: { "auto:in-progress": 1 }, dependencies: [], openChildren: 0 }, claims: [claim], journal: [], notes: {} }, title: "正在开发", url: "https://github.com/o/r/issues/1", branch: "auto/issue-1", upstream: [] },
      "issue:2": { task: { ref: "issue:2", project: "o/r", issue: { open: true, labels: { "auto:done": 1 }, dependencies: [], openChildren: 0 }, pr: { number: 20, state: "open", draft: false, head: doneHead, headAt: 1, stacked: false, labels: { "auto:pr": 1, "auto:ready": 1 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [] }, claims: [claim], journal: [{ type: "adopted" }, { type: "done", head: doneHead }, { type: "handed-over" }], notes: {} }, title: "脏工作树", url: "https://github.com/o/r/issues/2", prUrl: "https://github.com/o/r/pull/20", branch: "auto/issue-2", upstream: [] },
      "issue:3": { task: { ref: "issue:3", project: "o/r", issue: { open: true, labels: { "auto:in-progress": 1 }, dependencies: [], openChildren: 0 }, claims: [claim], journal: [], notes: {} }, title: "已暂停单", url: "https://github.com/o/r/issues/3", branch: "auto/issue-3", upstream: [] },
      "issue:4": { task: { ref: "issue:4", project: "o/r", issue: { open: true, labels: { "auto:done": 1 }, dependencies: [], openChildren: 0 }, pr: { number: 40, state: "open", draft: false, head: doneHead, headAt: 1, stacked: false, labels: { "auto:pr": 1, "auto:ready": 1 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [] }, claims: [claim], journal: [{ type: "adopted" }, { type: "done", head: doneHead }, { type: "handed-over" }], notes: {} }, title: "可以合并单", url: "https://github.com/o/r/issues/4", prUrl: "https://github.com/o/r/pull/40", branch: "auto/issue-4", upstream: [] },
    };
    const wtForge = {
      ...forge,
      list: async () => Object.keys(snaps),
      read: async (ref: string) => snaps[ref],
      owner: async () => machineId,
    } as unknown as Forge;

    const d = host({
      forge: () => wtForge,
      open: async () => ({ tool: wtTool, close: async () => {} }),
    });
    const init = await settingsOf(d);
    bodies.set(8, renderTeam(team));
    await d.saveSettings({
      ...init,
      machine: { ...init.machine, projects: [{ repo: "o/r", dir: workRepo, issue: 8, jobs: false, triage: false, mode: "dry" }] },
    });
    await d.tick();

    const list = await d.worktrees();
    assert.equal(list.length, 4);
    assert.equal((await d.state()).worktreeCount, 4);
    const byId = Object.fromEntries(list.map((w) => [w.id, w]));

    assert.deepEqual([byId["w-run"]!.running, byId["w-run"]!.beforeMergeable], [true, true]);
    assert.deepEqual([byId["w-dirty"]!.running, byId["w-dirty"]!.uncommitted, byId["w-dirty"]!.beforeMergeable], [false, true, false]);
    assert.deepEqual([byId["w-paused"]!.stage, byId["w-paused"]!.running, byId["w-paused"]!.beforeMergeable, byId["w-paused"]!.unpushed], ["paused", false, true, true]);
    assert.deepEqual([byId["w-done"]!.stage, byId["w-done"]!.running, byId["w-done"]!.beforeMergeable], ["done", false, false]);

    // 运行中不能删
    await assert.rejects(d.removeWorktree("w-run"), /运行中|正在运行/);
    // 有未提交改动不能删
    await assert.rejects(d.removeWorktree("w-dirty"), /未提交/);

    // 未到可合并阶段（已暂停 + 有未推送提交）：可删除，且保留本地分支和单子暂停态
    await d.removeWorktree("w-paused");
    assert.equal(sh(workRepo, "rev-parse", "refs/heads/auto/issue-3"), pausedHead);
    const savedAfterPaused = JSON.parse(readFileSync(join(dataDir, "records.json"), "utf8")) as { paused: Record<string, number> };
    assert.equal(savedAfterPaused.paused["o/r/issue:3"], 1);

    // 可合并阶段：可删除，且即使工具误删本地分支也能兜底恢复保留
    await d.removeWorktree("w-done");
    assert.equal(sh(workRepo, "rev-parse", "refs/heads/auto/issue-4"), doneHead);
    assert.equal((await d.worktrees()).length, 2);
    assert.equal((await d.state()).worktreeCount, 2);
  });
});
