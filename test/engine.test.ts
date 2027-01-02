import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Engine, type Project, type Setup } from "../server/engine.ts";
import type { Forge, Snapshot } from "../server/forge/forge.ts";
import { QUOTA_RESUME_BUFFER, type FlowSettings, type Local, type Task } from "../server/model.ts";
import { developersOf, flowSettings } from "../server/setup.ts";
import { teamSchema } from "../shared/settings.ts";
import { currentClaim } from "../server/ownership.ts";
import type { Sessions } from "../server/sessions/sessions.ts";

const agent = { model: "a/m", account: "a" };
const settings: FlowSettings = {
  dev: agent, requireCi: false, fixConflicts: true, reviewers: [{ id: "甲", ...agent }], reviewInParallel: true,
  rework: { enabled: true, rows: [{ session: "original" }] }, fixAttempts: 3, retries: 1, asks: 3, timeouts: { dev: 3_600_000, rework: 3_600_000, reviewers: {} }, ciGrace: 1, archive: true,
};

/** 内存里的平台和会话，写操作都记在 calls 里 */
class World {
  tasks = new Map<string, Task>();
  locals = new Map<string, Local>();
  calls: string[] = [];
  startedAgents = new Map<string, FlowSettings["dev"]>();
  startedTexts = new Map<string, string>();
  /** 让某个调用失败 */
  broken = new Set<string>();
  /** 写了但读不到 */
  stale = false;
  readonly repo: string;

  constructor(repo = "o/r") {
    this.repo = repo;
  }

  queued(number: number): Task {
    const ref = `issue:${number}`;
    const task: Task = { ref, project: this.repo, issue: { open: true, labels: { "auto:queued": number }, dependencies: [], hasOpenChildren: false }, claims: [], journal: [], notes: {} };
    this.tasks.set(ref, task);
    this.locals.set(ref, { sessions: [] });
    return task;
  }

  private call(name: string, detail = ""): void {
    this.calls.push(`${name} ${detail}`.trim());
    if (this.broken.has(name)) throw new Error(`${name} 失败`);
  }

  project(extra: Partial<Project> = {}): Project {
    const forge: Forge = {
      words: { platform: "GitHub", cli: "gh", pr: "PR" },
      prepare: async () => {},
      list: async () => {
        if (this.broken.has("list")) throw new Error("list 失败");
        return [...this.tasks.keys()];
      },
      read: async (ref): Promise<Snapshot> => {
        if (this.broken.has(`read ${ref}`)) throw new Error("读不到");
        const task = structuredClone(this.tasks.get(ref)!);
        if (this.stale) task.journal = [];
        return { task, title: "标题", url: "", branch: "b", upstream: [] };
      },
      owner: async (ref) => currentClaim(this.tasks.get(ref)!)?.machine,
      claim: async (ref, machine, offer) => {
        this.call("claim", ref);
        const { claims } = this.tasks.get(ref)!;
        claims.push({ id: claims.length + 1, machine: machine.id, ...offer });
      },
      label: async (number, add, remove) => {
        this.call("label", `${number} ${add.join()} -${remove.join()}`);
        const { labels } = this.tasks.get(`issue:${number}`)!.issue!;
        for (const l of remove) delete labels[l];
        for (const l of add) labels[l] = 1;
      },
      append: async (ref, _pr, entry, round) => {
        this.call("append", entry.type);
        this.tasks.get(ref)!.journal.push({ ...entry, round });
      },
      note: async (_number, key, value, body) => this.call("note", `${key}=${value} ${body}`),
      verdict: async (_pr, verdict, body) => this.call("verdict", `${verdict.pass} ${body}`),
      comment: async (number, body) => this.call("comment", `${number} ${body}`),
      retarget: async () => this.call("retarget"),
      closeIssue: async (number) => this.call("close", `${number}`),
      issueBody: async () => "",
      setIssueBody: async () => this.call("body"),
      runClaims: async () => [],
      claimRun: async () => this.call("claim-run"),
      dropRunClaims: async () => {},
      createIssue: async () => 1,
      inspect: async () => ({ trunk: "main", problems: [] }),
    };
    const sessions: Sessions = {
      refresh: async () => {},
      refs: async () => [],
      read: async ({ task }) => ({ local: structuredClone(this.locals.get(task.ref)!), quota: {} }),
      prepareBase: async ({ task }) => {
        this.call("base");
        this.locals.get(task.ref)!.workspace = { clean: true, base: "ready" };
      },
      start: async ({ task }, { key, text, agent }) => {
        this.startedAgents.set(key, agent);
        this.call("start", key);
        this.startedTexts.set(key, text);
        assert.ok(text.length > 100);
        const now = Date.now();
        this.locals.get(task.ref)!.sessions.push({ id: "s", role: "writer", state: "running", startedAt: now, lastActivityAt: now, turns: [{ key }] });
      },
      send: async (_s, _id, key) => this.call("send", key),
      resume: async (id) => this.call("resume", id),
      stop: async (id) => this.call("stop", id),
      choose: async (id) => this.call("choose", id),
      discard: async () => this.call("discard"),
      archive: async () => this.call("archive"),
      trunkHead: async () => "head",
      runs: async () => [],
      startRun: async () => this.call("start-run"),
      settleRun: async () => {},
    };
    return { repo: this.repo, trunk: "main", prompts: { reviewers: {} }, dryRun: false, pause: "off", settings, jobs: [], joinJobs: true, forge, sessions, ...extra };
  }
}

const engine = (projects: Project[], { logs, ...setup }: Partial<Setup> & { logs?: string[] } = {}) =>
  new Engine({ load: async () => ({ machine: { id: "m", name: "机器" }, total: 2, pause: "off", incomplete: false, projects, ...setup }), claimWait: 0, log: (m) => logs?.push(m) });

describe("调度循环", () => {
  it("切换开发者后，已认领和旧版转交单保留原模型与提示词，新单使用新配置", async () => {
    const w = new World();
    const old = teamSchema.parse({ dev: { model: "a/old", prompt: "旧指令 {{task}}", timeoutMinutes: 20 } });
    const next = teamSchema.parse({ dev: { model: "b/new", prompt: "新指令 {{task}}" }, devHistory: [old.dev] });
    const first = w.queued(1);
    w.broken.add("base");
    await engine([w.project({ developers: developersOf(old), settings: flowSettings(old) })]).tick();
    assert.equal(first.claims[0]?.developerVersion, developersOf(old).active);
    w.broken.clear();
    w.queued(2);
    const legacy = w.queued(3);
    legacy.claims.push({ id: 1, fresh: true, machine: "other", round: 1, since: 1 },
      { id: 2, fresh: false, machine: "m", round: 2, since: 2 });
    legacy.issue!.labels = { "auto:in-progress": 1 };
    const project = w.project({ developers: developersOf(next), settings: flowSettings(next), prompts: { dev: next.dev.prompt, reviewers: {} } });
    await engine([project], { total: 3 }).tick();
    for (const [key, model, prompt] of [["issue:1/1/dev/0/0", "a/old", "旧指令"], ["issue:2/1/dev/0/0", "b/new", "新指令"], ["issue:3/2/dev/0/0", "a/old", "旧指令"]] as const) {
      assert.equal(w.startedAgents.get(key)?.model, model, key);
      assert.ok(w.startedTexts.get(key)?.includes(prompt), key);
    }
  });
  it("返工沿用开发模型时按认领时的配置开新会话，仍发修改提示词", async () => {
    const w = new World();
    const old = teamSchema.parse({ dev: { model: "a/old", thinking: "high", mode: "full-access" } });
    const team = teamSchema.parse({
      dev: { model: "b/new" }, devHistory: [old.dev],
      rework: { rows: [{ session: "new", agent: "dev" }], prompt: "按意见修改 {{task}}" },
    });
    const task = w.queued(1);
    task.claims.push({ id: 1, fresh: true, machine: "m", round: 1, since: 1, developerVersion: developersOf(old).active });
    task.issue!.labels = { "auto:in-progress": 1 };
    task.pr = {
      number: 9, state: "open", draft: false, head: "h1", headAt: 1, stacked: false, labels: { "auto:pr": 2, "auto:fixing": 3 },
      ci: "passed", mergeable: "clean", verdicts: [], feedback: [],
    };
    task.journal.push({ type: "adopted", round: 1 }, { type: "rework", round: 1, cause: "review", head: "h1", feedback: [] });
    w.locals.set(task.ref, {
      workspace: { clean: true, base: "ready" },
      sessions: [{ id: "dev", role: "writer", state: "ended", startedAt: 1, lastActivityAt: 2, turns: [{ key: "issue:1/1/dev/0/0", outcome: { kind: "finished" } }] }],
    });
    await engine([w.project({ developers: developersOf(team), settings: flowSettings(team), prompts: { rework: team.rework.prompt, reviewers: {} } })]).tick();
    const key = "issue:1/1/rework/0/1/0";
    assert.deepEqual(w.startedAgents.get(key), { account: "a", model: "a/old", thinking: "high", mode: "full-access" });
    assert.ok(w.startedTexts.get(key)?.includes("按意见修改"));
  });
  it("从认领走到开会话，会话在跑时不再动", async () => {
    const w = new World();
    w.queued(1);
    const e = engine([w.project()]);
    await e.tick();
    assert.deepEqual(w.calls, ["claim issue:1", "label 1 auto:in-progress -auto:queued", "base", "start issue:1/1/dev/0/0"]);
    await e.tick();
    assert.equal(w.calls.length, 4);
  });
  it("只读试跑什么都不写，打算没变就不重复记", async () => {
    const w = new World();
    w.queued(1);
    const logs: string[] = [];
    const project = w.project({ dryRun: true });
    project.sessions.refresh = async () => assert.fail("试跑时不该更新本地仓库");
    const e = engine([project], { logs });
    await e.tick();
    await e.tick();
    assert.deepEqual(w.calls, []);
    assert.deepEqual(logs, ["[只读] o/r issue:1 认领第 1 轮"]);
    w.queued(2);
    await e.tick();
    assert.deepEqual(logs.slice(1), ["[只读] o/r issue:2 认领第 1 轮"]);
  });
  it("只读试跑在面板上写明读到了、启用后会做什么；读不到时写原因，留着上次的时间", async () => {
    const w = new World();
    w.queued(1);
    w.queued(2).issue!.dependencies = [{ number: 1, open: true, notPlanned: false, doneLabel: false, claimed: true, pr: "none" }];
    const going = w.queued(3);
    going.issue!.labels = { "auto:in-progress": 1 };
    going.claims.push({ id: 1, machine: "m", name: "机器", round: 1, fresh: true, since: 1, at: 1 });
    w.locals.set("issue:3", { sessions: [], workspace: { clean: true, base: "ready" } });
    const e = engine([w.project({ dryRun: true })]);
    await e.tick();
    const { cards, projects, used } = e.board();
    assert.deepEqual(cards.map((c) => [c.ref, c.plan]).sort(), [["issue:1", "领下这张单，开始做"], ["issue:2", undefined], ["issue:3", "开会话：开发（a/m）"]]);
    const { readAt } = projects[0]!.trial!;
    assert.ok(readAt);
    assert.deepEqual([projects[0]!.trial, used], [{ readAt }, 0]);
    w.broken.add("list");
    await e.tick();
    assert.deepEqual(e.board().projects[0]!.trial, { readAt, error: "list 失败" });
    assert.equal(e.board().cards.length, 3);
    w.broken = new Set(["read issue:2"]);
    await e.tick();
    assert.equal(e.board().projects[0]!.trial!.error, "#2 没读到：读不到");
    assert.deepEqual(w.calls, []);
  });
  it("启用的项目不带试跑结果", async () => {
    const w = new World();
    w.queued(1);
    const e = engine([w.project()]);
    await e.tick();
    assert.equal(e.board().projects[0]!.trial, undefined);
    assert.equal(e.board().cards[0]!.plan, undefined);
  });
  it("试跑的项目不占真正的名额，读不到也不影响启用的项目", async () => {
    const live = new World("o/live");
    const dry = new World("o/dry");
    for (const n of [1, 2]) {
      live.queued(n);
      dry.queued(n);
    }
    dry.broken.add("list");
    await engine([dry.project({ dryRun: true }), live.project()]).tick();
    assert.equal(live.calls.filter((c) => c.startsWith("claim")).length, 2);
  });
  it("有启用的项目没读到设置时，不接新单", async () => {
    const w = new World();
    w.queued(1);
    await engine([w.project()], { incomplete: true }).tick();
    assert.deepEqual(w.calls, []);
  });
  it("全部暂停或项目暂停时不认领、不推进", async () => {
    const w = new World();
    w.queued(1);
    const active = w.queued(2);
    active.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    active.issue!.labels = { "auto:in-progress": 1 };
    w.locals.set("issue:2", { workspace: { clean: true, base: "ready" }, sessions: [] });
    await engine([w.project()], { pause: "all" }).tick();
    await engine([w.project({ pause: "all" })]).tick();
    assert.deepEqual(w.calls, []);
  });
  it("项目不接新单（drain）模式：本项目进行中的单做到完成并释放名额，不接新单/转交/继续，且不阻塞同机其他项目", async () => {
    const a = new World("o/a");
    const b = new World("o/b");
    // 项目 A：1 张进行中（待审核）、1 张新排队、1 张转交、1 张 auto:resume
    const active = a.queued(1);
    active.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    active.issue!.labels = { "auto:in-progress": 1 };
    active.journal.push({ round: 1, type: "adopted" });
    active.pr = {
      number: 11, state: "open", draft: false, head: "h1", headAt: 1, stacked: false,
      labels: { "auto:pr": 1, "auto:reviewing": 1 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [],
    };
    a.locals.set("issue:1", { workspace: { clean: true, base: "ready" }, sessions: [] });
    a.queued(2);
    const release = a.queued(3);
    release.claims.push({ id: 1, machine: "other", round: 1, fresh: true, since: 1 });
    release.issue!.labels = { "auto:in-progress": 1, "auto:release": 2 };
    const resume = a.queued(4);
    resume.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    resume.issue!.labels = { "auto:done": 1 };
    resume.journal.push({ round: 1, type: "adopted" }, { round: 1, type: "done", head: "h4" }, { round: 1, type: "handed-over" });
    resume.pr = {
      number: 14, state: "open", draft: false, head: "h4", headAt: 1, stacked: false,
      labels: { "auto:pr": 1, "auto:ready": 1, "auto:resume": 5 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [],
    };
    // 项目 B（未暂停）：2 张新排队
    b.queued(1);
    b.queued(2);

    const projectA = a.project({ pause: "drain" });
    const labelPr = new Map<number, Task>([[11, active], [14, resume]]);
    const origLabel = projectA.forge.label;
    projectA.forge.label = async (number, add, remove) => {
      const t = labelPr.get(number);
      if (!t) return origLabel(number, add, remove);
      a.calls.push(`label ${number} ${add.join()} -${remove.join()}`.trim());
      for (const l of remove) delete t.pr!.labels[l];
      for (const l of add) t.pr!.labels[l] = 1;
    };
    projectA.forge.verdict = async (_pr, v) => {
      a.calls.push(`verdict ${v.pass}`);
      active.pr!.verdicts.push(v);
    };
    const e = engine([projectA, b.project()], { total: 2 });

    // 第一轮：A 进行中的单照常开审核，A 其余三张不认领/不分配；A 占 1 个名额，B 只能认领 1 张（受 total: 2 限制）
    await e.tick();
    assert.ok(a.calls.some((c) => c.startsWith("start issue:1/1/review/")));
    assert.ok(!a.calls.some((c) => c.startsWith("claim")));
    assert.ok(!a.calls.includes("append continue"));
    assert.deepEqual(b.calls.filter((c) => c.startsWith("claim")), ["claim issue:1"]);
    const board1 = e.board();
    assert.equal(board1.used, 2);
    assert.equal(board1.projects.find((p) => p.repo === "o/a")!.pause, "drain");
    assert.equal(board1.projects.find((p) => p.repo === "o/b")!.pause, "off");
    assert.deepEqual(board1.cards.find((c) => c.repo === "o/a" && c.ref === "issue:1")!.hints, []);
    assert.deepEqual(board1.cards.find((c) => c.repo === "o/a" && c.ref === "issue:2")!.hints, ["流程已暂停（不接新单）"]);
    assert.deepEqual(board1.cards.find((c) => c.repo === "o/b" && c.ref === "issue:2")!.hints, []);

    // A 的进行中单审核通过并完成、释放名额
    const reviewSession = a.locals.get("issue:1")!.sessions[0]!;
    reviewSession.role = "review";
    reviewSession.reviewer = "甲";
    reviewSession.head = "h1";
    reviewSession.state = "ended";
    reviewSession.turns[0]!.outcome = { kind: "verdict", head: "h1", pass: true };
    a.calls = [];
    b.calls = [];
    await e.tick();
    assert.ok(a.calls.includes("append handed-over"));
    assert.ok(!a.calls.some((c) => c.startsWith("claim")));
    assert.ok(!a.calls.includes("append continue"));
    assert.equal(e.board().used, 1);

    // 下一轮：空出的名额交给 B 认领第 2 张，A 依然什么都不认领/不分配
    a.calls = [];
    b.calls = [];
    await e.tick();
    assert.deepEqual(a.calls, []);
    assert.deepEqual(b.calls.filter((c) => c.startsWith("claim")), ["claim issue:2"]);
    assert.equal(e.board().used, 2);
  });
  it("不接新单（drain）模式：进行中的单一路推进到完成并释放名额，不认领新单、不接手转交、不分配继续名额", async () => {
    const w = new World();
    // 1. 进行中的单（本机拥有，已有 PR，等审核）
    const active = w.queued(1);
    active.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    active.issue!.labels = { "auto:in-progress": 1 };
    active.journal.push({ round: 1, type: "adopted" });
    active.pr = {
      number: 11, state: "open", draft: false, head: "h1", headAt: 1, stacked: false,
      labels: { "auto:pr": 1, "auto:reviewing": 1 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [],
    };
    w.locals.set("issue:1", { workspace: { clean: true, base: "ready" }, sessions: [] });
    // 2. 新排队的单
    w.queued(2);
    // 3. 别的机器申请转交的单
    const release = w.queued(3);
    release.claims.push({ id: 1, machine: "other", round: 1, fresh: true, since: 1 });
    release.issue!.labels = { "auto:in-progress": 1, "auto:release": 2 };
    // 4. 本机已完成但人打了 auto:resume 的单
    const resume = w.queued(4);
    resume.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    resume.issue!.labels = { "auto:done": 1 };
    resume.journal.push({ round: 1, type: "adopted" }, { round: 1, type: "done", head: "h4" }, { round: 1, type: "handed-over" });
    resume.pr = {
      number: 14, state: "open", draft: false, head: "h4", headAt: 1, stacked: false,
      labels: { "auto:pr": 1, "auto:ready": 1, "auto:resume": 5 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [],
    };

    const project = w.project();
    const labelPr = new Map<number, Task>([[11, active], [14, resume]]);
    const origLabel = project.forge.label;
    project.forge.label = async (number, add, remove) => {
      const t = labelPr.get(number);
      if (!t) return origLabel(number, add, remove);
      w.calls.push(`label ${number} ${add.join()} -${remove.join()}`.trim());
      for (const l of remove) delete t.pr!.labels[l];
      for (const l of add) t.pr!.labels[l] = 1;
    };
    project.forge.verdict = async (_pr, v) => {
      w.calls.push(`verdict ${v.pass}`);
      active.pr!.verdicts.push(v);
    };
    const e = engine([project], { pause: "drain" });

    // 第一轮：进行中的单正常开审核会话；其余三张都不碰
    await e.tick();
    assert.ok(w.calls.some((c) => c.startsWith("start issue:1/1/review/")));
    assert.ok(!w.calls.some((c) => c.startsWith("claim")));
    assert.ok(!w.calls.includes("append continue"));
    assert.equal(e.board().used, 1);
    assert.deepEqual(e.board().cards.find((c) => c.ref === "issue:1")!.hints, []);
    assert.deepEqual(e.board().cards.find((c) => c.ref === "issue:2")!.hints, ["本机已暂停（不接新单）"]);

    // 审核通过后推进到 done / auto:ready 并释放名额，空出名额后仍不接新单
    const reviewSession = w.locals.get("issue:1")!.sessions[0]!;
    reviewSession.role = "review";
    reviewSession.reviewer = "甲";
    reviewSession.head = "h1";
    reviewSession.state = "ended";
    reviewSession.turns[0]!.outcome = { kind: "verdict", head: "h1", pass: true };
    w.calls = [];
    await e.tick();
    assert.ok(w.calls.includes("append handed-over"));
    assert.equal(e.board().used, 0);
    assert.ok(!w.calls.some((c) => c.startsWith("claim")));
    assert.ok(!w.calls.includes("append continue"));

    // 下一轮名额全空，依然不认领新单、不接手转交、不分配继续名额
    w.calls = [];
    await e.tick();
    assert.deepEqual(w.calls, []);
  });
  it("按单子暂停和恢复：立即停掉该单在跑会话并冻结推进，恢复后继续", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    task.issue!.labels = { "auto:in-progress": 1 };
    const now = Date.now();
    w.locals.set("issue:1", {
      workspace: { clean: true, base: "ready" },
      sessions: [{ id: "s1", role: "writer", state: "running", startedAt: now, lastActivityAt: now, turns: [{ key: "issue:1/1/dev/0/0" }] }],
    });
    const project = w.project();
    const stopped: [string, string | undefined][] = [];
    project.sessions.stop = async (id, reason) => {
      stopped.push([id, reason]);
      const s = w.locals.get("issue:1")!.sessions.find((x) => x.id === id)!;
      s.state = "ended";
      s.turns.at(-1)!.outcome = { kind: reason === "paused" ? "paused" : "crashed" };
    };
    const e = engine([project]);
    await e.tick();
    assert.equal(e.board().cards[0]!.paused, undefined);

    await e.setTaskPaused("o/r", "issue:1", true);
    assert.equal(e.board().cards[0]!.paused, true);
    await e.tick();
    assert.deepEqual(stopped, [["s1", "paused"]]);
    assert.ok(!w.calls.some((c) => c.startsWith("send") || c.startsWith("start")));

    await e.setTaskPaused("o/r", "issue:1", false);
    assert.equal(e.board().cards[0]!.paused, undefined);
    await e.tick();
    assert.ok(w.calls.includes("send issue:1/1/dev/0/1"));

    // 排队的单子不能暂停
    w.queued(2);
    await assert.rejects(e.setTaskPaused("o/r", "issue:2", true), /不能暂停/);
  });
  it("限额到点自动续跑，以及单个进度会话手动续跑", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    task.issue!.labels = { "auto:in-progress": 1, "auto:quota": 2 };
    const now = Date.now();
    w.locals.set("issue:1", {
      workspace: { clean: true, base: "ready" },
      sessions: [
        { id: "s1", role: "writer", state: "quota", quotaUntil: now + 60 * 60_000, startedAt: now, lastActivityAt: now, turns: [{ key: "issue:1/1/dev/0/0" }] },
        { id: "s2", role: "review", reviewer: "a", head: "h1", state: "quota", quotaUntil: now + 60 * 60_000, startedAt: now, lastActivityAt: now, turns: [{ key: "issue:1/1/review/0/h1/first/a/0" }] },
      ],
    });
    const project = w.project();
    project.sessions.resume = async (id) => {
      w.calls.push(`resume ${id}`);
      const s = w.locals.get("issue:1")!.sessions.find((x) => x.id === id)!;
      s.state = "running";
      delete s.quotaUntil;
    };
    const e = engine([project]);
    // 未到点时不自动续跑，但对应进度事件标记 quotaResume
    await e.tick();
    assert.deepEqual(w.calls, []);
    assert.equal(e.board().cards[0]!.events.find((ev) => ev.session === "s1")?.quotaResume, true);
    assert.equal(e.board().cards[0]!.events.find((ev) => ev.session === "s2")?.quotaResume, true);

    // 只续跑 s1，不影响 s2
    await e.resumeQuota("o/r", "issue:1", "s1");
    assert.deepEqual(w.calls, ["resume s1"]);
    assert.equal(e.board().cards[0]!.events.find((ev) => ev.session === "s1")?.quotaResume, undefined);
    assert.equal(e.board().cards[0]!.events.find((ev) => ev.session === "s2")?.quotaResume, true);
    // 已不在 quota 状态时，再次手动续跑报错
    await assert.rejects(e.resumeQuota("o/r", "issue:1", "s1"), /没有因额度用完而停住/);

    // 到点后由 tick 自动触发 resume
    w.calls = [];
    w.locals.get("issue:1")!.sessions[0]!.state = "quota";
    w.locals.get("issue:1")!.sessions[0]!.quotaUntil = Date.now() - QUOTA_RESUME_BUFFER - 1000;
    await e.tick();
    assert.ok(w.calls.includes("resume s1"));
  });
  it("面板展示限额冷却中的提供方，并支持手动清除", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    const until = Date.now() + 30 * 60_000;
    const project = w.project();
    const read = project.sessions.read.bind(project.sessions);
    project.sessions.read = async (snap) => ({ ...(await read(snap)), quota: { claude: until } });
    const cleared: string[] = [];
    const e = new Engine({
      load: async () => ({ machine: { id: "m", name: "机器" }, total: 2, pause: "off", projects: [project], incomplete: false }),
      log: () => {},
      claimWait: 1,
      clearQuota: (account) => cleared.push(account),
    });
    await e.tick();
    assert.deepEqual(e.board().quotas, [{ account: "claude", until }]);
    e.clearQuota("claude");
    assert.deepEqual(cleared, ["claude"]);
    assert.deepEqual(e.board().quotas, []);
  });
  it("备用审核者支持独立提示词，未设置时复用主审核者提示词", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    task.issue!.labels = { "auto:in-progress": 1 };
    task.journal.push({ round: 1, type: "adopted" });
    task.pr = {
      number: 10, state: "open", draft: false, head: "h1", headAt: 1, stacked: false,
      labels: { "auto:pr": 1, "auto:reviewing": 1 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [],
    };
    w.locals.set("issue:1", { workspace: { clean: true, base: "ready" }, sessions: [] });
    const startedTexts: Record<string, string> = {};
    const project = w.project({
      settings: {
        ...w.project().settings,
        reviewers: [
          { id: "a", model: "p1/ra", account: "p1", fallback: { model: "p2/fa", account: "p2" } },
          { id: "b", model: "p1/rb", account: "p1", fallback: { model: "p2/fb", account: "p2" } },
        ],
      },
      prompts: {
        reviewers: { a: "主提示词A {{task}}", b: "主提示词B {{task}}" },
        reviewerFallbacks: { a: "独立备用提示词A {{task}}" },
      },
    });
    const read = project.sessions.read.bind(project.sessions);
    project.sessions.read = async (snap) => ({ ...(await read(snap)), quota: { p1: Date.now() + 60_000 } });
    project.sessions.start = async (_snap, launch) => {
      startedTexts[launch.reviewer!] = launch.text;
    };
    const e = engine([project]);
    await e.tick();
    assert.match(startedTexts["a"] ?? "", /独立备用提示词A/);
    assert.match(startedTexts["b"] ?? "", /主提示词B/);
  });
  it("有单没读到时不接新单，已有的照做", async () => {
    const w = new World();
    w.queued(1).claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    w.queued(2);
    w.queued(3);
    w.broken.add("read issue:2");
    await engine([w.project()]).tick();
    assert.ok(!w.calls.some((c) => c.startsWith("claim")));
    assert.ok(w.calls.includes("start issue:1/1/dev/0/0"));
  });
  it("一张单出错不影响别的单，一个项目读不到不影响别的项目已有的单", async () => {
    const a = new World("o/a");
    const b = new World("o/b");
    a.broken.add("list");
    for (const n of [1, 2]) b.queued(n).claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: n });
    const project = b.project();
    const { start } = project.sessions;
    project.sessions.start = async (s, l) => (s.task.ref === "issue:1" ? Promise.reject(new Error("开不了")) : start(s, l));
    const logs: string[] = [];
    await engine([a.project(), project], { logs }).tick();
    assert.ok(b.calls.includes("start issue:2/1/dev/0/0"));
    assert.match(logs.join("\n"), /o\/a 读取失败/);
    assert.match(logs.join("\n"), /o\/b issue:1 出错，下一轮再试：开不了/);
  });
  it("失败的动作下一轮重来", async () => {
    const w = new World();
    w.queued(1);
    w.broken.add("label");
    const e = engine([w.project()]);
    await e.tick();
    assert.ok(!w.calls.some((c) => c.startsWith("start")));
    w.broken.clear();
    await e.tick();
    assert.ok(w.calls.includes("start issue:1/1/dev/0/0"));
  });
  it("别的项目有同编号的单时，名额分别算", async () => {
    const a = new World("o/a");
    const b = new World("o/b");
    a.queued(1);
    b.queued(1);
    await engine([a.project({ limit: 1 }), b.project({ limit: 1 })]).tick();
    assert.deepEqual([a, b].map((w) => w.calls.filter((c) => c.startsWith("claim")).length), [1, 1]);
  });
  it("中途被别的机器接走就停手", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    const project = w.project();
    project.forge.owner = async () => "别的机器";
    await engine([project]).tick();
    assert.deepEqual(w.calls, []);
  });
  it("停下时先留言带上会话的说明，再记录；读到旧数据时不重复记录", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    task.issue!.labels = { "auto:in-progress": 1 };
    w.locals.set("issue:1", {
      workspace: { clean: true, base: "ready" },
      sessions: [{ id: "s", role: "writer", state: "ended", startedAt: 1, lastActivityAt: 2, turns: [{ key: "issue:1/1/dev/0/0", outcome: { kind: "question" }, report: "舍入方式怎么定？" }] }],
    });
    const e = engine([w.project()]);
    w.stale = true;
    await e.tick();
    await e.tick();
    assert.equal(w.calls.filter((c) => c === "append stop").length, 1);
    assert.match(w.calls[0]!, /^note stop:1\/0=needs_answer [^]*> 舍入方式怎么定？/);
    w.stale = false;
    await e.tick();
    assert.ok(w.calls.includes("label 1 auto:blocked -auto:in-progress"));
  });
  it("面板：显示名额和卡片，读不到时留着上次的；按钮改标签，单子变了就不执行", async () => {
    const w = new World();
    for (const n of [1, 2, 3]) w.queued(n);
    const e = engine([w.project()]);
    assert.deepEqual(e.board().cards, []);
    await e.tick();
    const columns = () => e.board().cards.map((c) => [c.ref, c.column]).sort();
    const expected = [["issue:1", "working"], ["issue:2", "working"], ["issue:3", "queued"]];
    assert.deepEqual(columns(), expected);
    assert.deepEqual([e.board().used, e.board().total], [2, 2]);
    w.broken.add("list");
    await e.tick();
    assert.deepEqual(columns(), expected);
    w.broken.clear();
    await e.command("o/r", "issue:3", "unqueue");
    assert.equal(w.calls.at(-1), "label 3  -auto:queued");
    assert.equal(columns().length, 2);
    await assert.rejects(e.command("o/r", "issue:3", "unqueue"), /刚刚变了/);
    await e.command("o/r", "issue:1", "close");
    assert.equal(w.calls.at(-1), "close 1");
  });
  it("重新分诊先记录新请求再移除已分诊和状态标签，保留来源", async () => {
    const w = new World();
    const task = w.queued(1);
    const at = Date.now() + 60_000;
    task.issue!.labels = { "auto:qa": 1, "auto:bug-triaged": 2, "auto:bug-skipped": 2 };
    task.triage = [{ decision: "skip", severity: "low", at, triggerAt: 1, machine: "other" }];
    const e = engine([w.project()]);
    await e.tick();
    w.calls = [];
    await e.command("o/r", "issue:1", "retriage");
    assert.ok(w.calls[0]?.startsWith(`note retriage=${at + 1} `));
    assert.ok(w.calls[1]?.startsWith("label 1 "));
    assert.deepEqual(task.issue!.labels, { "auto:qa": 1 });
  });
  describe("答复并继续", () => {
    const stopped = () => {
      const w = new World();
      const task = w.queued(1);
      task.issue!.labels = { "auto:blocked": 1 };
      task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 0 });
      task.journal.push({ type: "stop", reason: "needs_answer", round: 1 });
      return w;
    };
    it("先发评论，再打继续的标签", async () => {
      const w = stopped();
      const e = engine([w.project({ pause: "all" })]);
      await e.tick();
      w.calls = [];
      await e.answer("o/r", "issue:1", " 先减后折 ");
      assert.deepEqual(w.calls, ["comment 1 先减后折", "label 1 auto:queued -"]);
      await assert.rejects(e.answer("o/r", "issue:1", "再答一次"), /刚刚变了/);
      assert.equal(w.calls.length, 2);
    });
    it("标签没打上时重试，不重复发评论；答复改了就再发", async () => {
      const w = stopped();
      const e = engine([w.project({ pause: "all" })]);
      await e.tick();
      w.calls = [];
      w.broken.add("label");
      await assert.rejects(e.answer("o/r", "issue:1", "先减"), /label 失败/);
      await assert.rejects(e.answer("o/r", "issue:1", "先减"), /label 失败/);
      assert.deepEqual(w.calls.filter((c) => c.startsWith("comment")), ["comment 1 先减"]);
      w.broken.clear();
      await e.answer("o/r", "issue:1", "先折");
      assert.deepEqual(w.calls.slice(-2), ["comment 1 先折", "label 1 auto:queued -"]);
    });
    it("空的、冒充程序评论的、不是停下的、只读试跑的都不发", async () => {
      const w = stopped();
      w.queued(2);
      const e = engine([w.project({ pause: "all" })]);
      await e.tick();
      w.calls = [];
      await assert.rejects(e.answer("o/r", "issue:1", " "), /还没写/);
      await assert.rejects(e.answer("o/r", "issue:1", "<!-- foreman:x -->"), /不能以/);
      await assert.rejects(e.answer("o/r", "issue:2", "好"), /刚刚变了/);
      const dry = engine([w.project({ dryRun: true })]);
      await dry.tick();
      await assert.rejects(dry.answer("o/r", "issue:1", "好"), /只读试跑/);
      assert.deepEqual(w.calls, []);
    });
  });
  it("只读试跑的项目不能从面板操作", async () => {
    const w = new World();
    w.queued(1);
    const e = engine([w.project({ dryRun: true })]);
    await e.tick();
    await assert.rejects(e.command("o/r", "issue:1", "unqueue"), /只读试跑/);
    assert.deepEqual(w.calls, []);
  });
  it("仅对上一轮未通过的审核者注入再审说明，上一轮通过的审核者不注入", async () => {
    const w = new World();
    const task = w.queued(1);
    task.claims.push({ id: 1, machine: "m", round: 1, fresh: true, since: 1 });
    task.issue!.labels = { "auto:in-progress": 1 };
    task.journal.push({ round: 1, type: "adopted" });
    task.pr = {
      number: 11, state: "open", draft: false, head: "h2", headAt: 2, stacked: false,
      labels: { "auto:pr": 1, "auto:reviewing": 1 }, ci: "passed", mergeable: "clean",
      verdicts: [
        { reviewer: "甲", head: "h1", pass: true },
        { reviewer: "乙", head: "h0", pass: false },
      ],
      feedback: [],
    };
    w.locals.set("issue:1", { workspace: { clean: true, base: "ready" }, sessions: [] });
    const project = w.project({
      settings: {
        ...settings,
        reviewers: [{ id: "甲", ...agent }, { id: "乙", ...agent }],
      },
      prompts: { reviewers: {} },
    });
    await engine([project]).tick();
    const aText = [...w.startedTexts.entries()].find(([k]) => k.includes("/甲/"))?.[1];
    const bText = [...w.startedTexts.entries()].find(([k]) => k.includes("/乙/"))?.[1];
    assert.match(aText!, /git diff h1 h2/);
    assert.match(bText!, /git diff h0 h2/);
    assert.doesNotMatch(bText!, /git diff origin/);
    w.locals.get("issue:1")!.sessions = [];
    w.startedTexts.clear();
    await engine([{ ...project, reviewScope: "full" }]).tick();
    assert.match([...w.startedTexts.values()][0]!, /git diff origin\/main\.\.\.h2/);
    assert.ok(aText && !aText.includes("再审说明"), "上一轮已通过的审核者不应收到再审说明");
    assert.ok(bText && bText.includes("再审说明"), "上一轮未通过的审核者应收到再审说明");
  });
  it("正在跑时再触发，跑完补一轮，不会同时跑两轮", async () => {
    const w = new World();
    const project = w.project();
    let active = 0;
    let rounds = 0;
    project.forge.list = async () => {
      assert.equal(++active, 1);
      await new Promise((r) => setTimeout(r, 5));
      active--;
      rounds++;
      return [];
    };
    const e = engine([project]);
    await Promise.all([e.tick(), e.tick(), e.tick()]);
    assert.equal(rounds, 2);
  });
});
