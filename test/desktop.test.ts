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
  it("只认真正的设置 Issue", async () => {
    const d = host();
    await d.addProject(repo);
    await assert.rejects(d.useIssue("o/r", 9), /不是 Foreman 的设置 Issue/);
    bodies.set(8, renderTeam(team));
    await d.useIssue("o/r", 8);
    assert.equal((await d.state()).settings.machine.projects[0]!.issue, 8);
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
});
