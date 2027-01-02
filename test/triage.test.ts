import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { teamSchema, type TriageSettings } from "../shared/settings.ts";
import type { Forge, Snapshot, TriageCandidate, TriageClaim } from "../server/forge/forge.ts";
import { ISSUE_STATUS, type Agent, type Label, type Outcome, type Ref, type Session, type Task, type Time, type TriageRecord } from "../server/model.ts";
import { autoQueuedSeverity, newTaskRank, plan } from "../server/scheduler.ts";
import type { LocalTriage, Sessions, TriageMark } from "../server/sessions/sessions.ts";
import { dayStartAt, resolveTriageOutcome, TriageRunner, triageTriggerAt, type TriageProject } from "../server/triage.ts";

const MINUTE = 60_000;
const BASE_NOW = Date.UTC(2026, 11, 29, 9, 0, 0);

const defaultTriage = (over: Partial<TriageSettings> = {}): TriageSettings => ({
  ...teamSchema.parse({}).triage,
  mode: "auto",
  ...over,
});

const candidate = (over: Partial<TriageCandidate> = {}): TriageCandidate => ({
  number: 10,
  title: "点击提交后页面崩溃",
  url: "https://github.com/o/r/issues/10",
  open: true,
  entryLabels: { "auto:qa": BASE_NOW - MINUTE },
  labels: { "auto:qa": BASE_NOW - MINUTE },
  triage: [],
  internal: false,
  ...over,
});

describe("Bug 自动分诊纯规则", () => {
  it("筛选历史开放单，排除状态标签、已分诊标记和内部单", () => {
    const cfg = { labels: ["auto:qa", "auto:bug"] };
    assert.equal(triageTriggerAt(candidate({ entryLabels: { "auto:qa": 1200 }, labels: { "auto:qa": 1200 } }), cfg), 1200);
    assert.equal(triageTriggerAt(candidate({ entryLabels: { "auto:qa": 0 } }), cfg), 0);
    assert.equal(triageTriggerAt(candidate({ entryLabels: { bug: 900 } }), cfg), undefined);
    assert.equal(triageTriggerAt(candidate({ labels: { "auto:bug-triaged": 0 }, retriageAt: BASE_NOW }), cfg), undefined);
    // 已有任意开发/分诊状态标签的不触发
    for (const status of ISSUE_STATUS) {
      assert.equal(triageTriggerAt(candidate({ entryLabels: { "auto:bug": 2000 }, labels: { "auto:bug": 2000, [status]: 2000 } }), cfg), undefined);
    }
    // 内部 Issue 或已关闭不触发
    assert.equal(triageTriggerAt(candidate({ internal: true, entryLabels: { "auto:qa": 2000 }, labels: {} }), cfg), undefined);
    assert.equal(triageTriggerAt(candidate({ open: false, entryLabels: { "auto:qa": 2000 }, labels: {} }), cfg), undefined);
  });

  it("旧结论不因补打入口或移除状态而失效，重分诊请求只消费一次", () => {
    const cfg = { labels: ["auto:qa"] };
    const done: TriageRecord = { decision: "skip", severity: "low", triggerAt: 1200, at: 1250, machine: "m1" };
    assert.equal(triageTriggerAt(candidate({ triage: [done] }), cfg), undefined);
    assert.equal(triageTriggerAt(candidate({ triage: [done], retriageAt: 1220 }), cfg), undefined);
    assert.equal(triageTriggerAt(candidate({ triage: [done, { ...done, triggerAt: 1500, at: 1600 }], retriageAt: 1500 }), cfg), undefined);
    assert.equal(triageTriggerAt(candidate({ entryLabels: { "auto:qa": 1200 }, labels: {}, triage: [done], retriageAt: 1500 }), cfg), 1500);
  });

  it("三档裁决、仅建议模式与每日上限硬熔断", () => {
    assert.deepEqual(resolveTriageOutcome("skip", "low", { mode: "auto", dailyLimit: 3 }, 0), { targetLabel: "auto:bug-skipped", autoQueued: false });
    assert.deepEqual(resolveTriageOutcome("ask", "p2", { mode: "auto", dailyLimit: 3 }, 0), { targetLabel: "auto:bug-pending", autoQueued: false });
    assert.deepEqual(resolveTriageOutcome("queue", "p0", { mode: "auto", dailyLimit: 3 }, 2), { targetLabel: "auto:queued", autoQueued: true });
    assert.deepEqual(resolveTriageOutcome("queue", "p0", { mode: "suggest", dailyLimit: 3 }, 0), { targetLabel: "auto:bug-pending", autoQueued: false, downgraded: "suggest" });
    assert.deepEqual(resolveTriageOutcome("queue", "p1", { mode: "auto", dailyLimit: 3 }, 3), { targetLabel: "auto:bug-pending", autoQueued: false, downgraded: "daily_limit" });
  });

  it("读取旧设置时丢弃分诊 since，重启后同样补查旧单", () => {
    const { triage } = teamSchema.parse({ triage: { mode: "auto", since: BASE_NOW } });
    assert.ok(!("since" in triage));
    assert.equal(triageTriggerAt(candidate(), triage), BASE_NOW - MINUTE);
  });

  it("dayStartAt 按指定时区算自然日 00:00", () => {
    // 2026-12-29 01:30 Asia/Shanghai = 2026-12-28 17:30 UTC，当日 00:00 应为 2026-12-28 16:00 UTC
    const at = Date.UTC(2026, 11, 28, 17, 30, 0);
    assert.equal(dayStartAt(at, "Asia/Shanghai"), Date.UTC(2026, 11, 28, 16, 0, 0));
  });
});

describe("5 档调度优先级", () => {
  const issueTask = (n: number, queuedAt: Time, triage?: TriageRecord[]): Task => ({
    ref: `issue:${n}`,
    project: "p",
    issue: { open: true, labels: { "auto:queued": queuedAt }, dependencies: [], hasOpenChildren: false },
    claims: [],
    journal: [],
    notes: {},
    ...(triage && { triage }),
  });

  it("auto:resume > 转交 > 自动放行 p0 > 人工新单（含覆写入队） > 自动放行 p1", () => {
    const autoP1 = issueTask(1, 100, [{ decision: "queue", severity: "p1", triggerAt: 50, at: 95, autoQueued: true, machine: "m1" }]);
    const human = issueTask(2, 200);
    const overridden = issueTask(3, 250, [{ decision: "ask", severity: "p2", triggerAt: 50, at: 90, autoQueued: false, machine: "m1" }]);
    const autoP0 = issueTask(4, 300, [{ decision: "queue", severity: "p0", triggerAt: 50, at: 295, autoQueued: true, machine: "m1" }]);
    const transfer: Task = {
      ref: "issue:5",
      project: "p",
      issue: { open: true, labels: { "auto:in-progress": 10, "auto:release": 400 }, dependencies: [], hasOpenChildren: false },
      claims: [{ id: 1, machine: "other", round: 1, fresh: true, since: 10 }],
      journal: [],
      notes: {},
    };
    const resume: Task = {
      ref: "issue:6",
      project: "p",
      issue: { open: true, labels: { "auto:done": 20 }, dependencies: [], hasOpenChildren: false },
      pr: { number: 6, state: "open", draft: false, head: "h", headAt: 10, stacked: false, labels: { "auto:pr": 10, "auto:ready": 20, "auto:resume": 500 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [] },
      claims: [{ id: 2, machine: "me", round: 1, fresh: true, since: 10 }],
      journal: [{ round: 1, type: "adopted" }, { round: 1, type: "done", head: "h" }, { round: 1, type: "handed-over" }],
      notes: {},
    };

    assert.equal(autoQueuedSeverity(autoP0), "p0");
    assert.equal(autoQueuedSeverity(autoP1), "p1");
    assert.equal(autoQueuedSeverity(human), undefined);
    assert.equal(autoQueuedSeverity(overridden), undefined);
    assert.deepEqual([newTaskRank(autoP0), newTaskRank(human), newTaskRank(overridden), newTaskRank(autoP1)], [2, 3, 3, 4]);

    const all = [autoP1, human, overridden, autoP0, transfer, resume];
    const order = (limit: number) => {
      const p = plan(all, "me", { total: limit, perProject: {} });
      return [...p.grants, ...p.claims.map((c) => c.ref)];
    };
    assert.deepEqual(order(1), ["issue:6"]);
    assert.deepEqual(order(2), ["issue:6", "issue:5"]);
    assert.deepEqual(order(3), ["issue:6", "issue:5", "issue:4"]);
    assert.deepEqual(order(4), ["issue:6", "issue:5", "issue:4", "issue:2"]);
    assert.deepEqual(order(5), ["issue:6", "issue:5", "issue:4", "issue:2", "issue:3"]);
    assert.deepEqual(order(6), ["issue:6", "issue:5", "issue:4", "issue:2", "issue:3", "issue:1"]);
  });
});

describe("TriageRunner 多机抢单、落结论与异常切换", () => {
  interface FakeIssue {
    number: number;
    title: string;
    open: boolean;
    entryLabels: Record<string, Time>;
    labels: Partial<Record<Label, Time>>;
    triage: TriageRecord[];
    claims: TriageClaim[];
    comments: string[];
    retriageAt?: Time;
  }

  function harness(initial: FakeIssue[], opts: { dailyUsed?: number; triage?: Partial<TriageSettings>; dryRun?: boolean; asks?: number; retries?: number } = {}) {
    let now = BASE_NOW;
    let nextId = 1;
    const issues = new Map(initial.map((i) => [i.number, i]));
    const active = new Map<string, { mark: TriageMark; workspaceId: string; sessions: Session[]; clean: boolean; settled?: { keep?: boolean } }>();
    const logs: string[] = [];
    const prompts: string[] = [];

    const forge: Forge = {
      words: { platform: "GitHub", cli: "gh", pr: "PR" },
      prepare: async () => {},
      list: async () => [],
      read: async (ref: Ref): Promise<Snapshot> => {
        const n = Number(ref.split(":")[1]);
        const i = issues.get(n)!;
        return {
          task: {
            ref,
            project: "o/r",
            issue: { open: i.open, labels: { ...i.labels }, dependencies: [], hasOpenChildren: false },
            claims: [],
            journal: [],
            notes: {},
            ...(i.triage.length && { triage: [...i.triage] }),
          },
          title: i.title,
          url: `https://github.com/o/r/issues/${n}`,
          branch: `auto/issue-${n}`,
          upstream: [],
        };
      },
      owner: async () => undefined,
      claim: async () => {},
      label: async (number, add, remove) => {
        const i = issues.get(number)!;
        for (const l of add) i.labels[l] = now;
        for (const l of remove) delete i.labels[l];
      },
      append: async () => {},
      note: async () => {},
      verdict: async () => {},
      comment: async () => {},
      retarget: async () => {},
      closeIssue: async () => {},
      issueBody: async () => "",
      setIssueBody: async () => {},
      runClaims: async () => [],
      claimRun: async () => {},
      dropRunClaims: async (ids) => {
        for (const i of issues.values()) i.claims = i.claims.filter((c) => !ids.includes(c.id));
      },
      createIssue: async () => 1,
      inspect: async () => ({ trunk: "main", problems: [] }),
      triageCandidates: async (labels, number) =>
        [...issues.values()].filter((i) => number === undefined || i.number === number).map((i): TriageCandidate => ({
          number: i.number,
          title: i.title,
          url: `https://github.com/o/r/issues/${i.number}`,
          open: i.open,
          entryLabels: Object.fromEntries(Object.entries(i.entryLabels).filter(([k]) => labels.includes(k))),
          labels: { ...i.labels },
          triage: [...i.triage],
          retriageAt: i.retriageAt,
          internal: false,
        })),
      triageDailyCount: async (dayStart) => {
        const recorded = [...issues.values()].filter((i) => i.triage.some((r) => r.autoQueued && r.at >= dayStart)).length;
        return (opts.dailyUsed ?? 0) + recorded;
      },
      triageClaims: async (number) => [...issues.get(number)!.claims],
      claimTriage: async (number, machine, triggerAt) => {
        issues.get(number)!.claims.push({ id: nextId++, machine: machine.id, triggerAt });
      },
      triageResult: async (number, record, body) => {
        const i = issues.get(number)!;
        i.triage.push({ ...record, report: body });
        i.comments.push(body);
      },
    };

    const sessions = (machineId: string): Sessions => ({
      refresh: async () => {},
      refs: async () => [],
      read: async () => ({ local: { sessions: [] }, quota: {} }),
      prepareBase: async () => {},
      start: async () => {},
      send: async () => {},
      resume: async (id) => {
        for (const item of active.values()) {
          const s = item.sessions.find((x) => x.id === id);
          if (s) s.state = "running";
        }
      },
      stop: async (id) => {
        for (const item of active.values()) {
          const s = item.sessions.find((x) => x.id === id);
          if (s) {
            s.state = "ended";
            s.stopRequestedAt = now;
          }
        }
      },
      choose: async () => {},
      discard: async () => {},
      archive: async () => {},
      trunkHead: async () => "abc1234",
      runs: async () => [],
      startRun: async () => {},
      settleRun: async () => {},
      triages: async (): Promise<LocalTriage[]> =>
        [...active.entries()]
          .filter(([k]) => k.startsWith(`${machineId}:`))
          .map(([, v]) => ({ mark: v.mark, workspaceId: v.workspaceId, sessions: v.sessions, quota: {}, clean: v.clean })),
      startTriage: async (mark, _branch, launch) => {
        prompts.push(launch.text);
        const key = `${machineId}:${mark.issue}`;
        const existing = active.get(key) ?? { mark, workspaceId: `ws-${machineId}-${mark.issue}`, sessions: [], clean: true };
        existing.sessions.push({
          id: `s-${nextId++}`,
          role: "triage",
          state: "running",
          startedAt: now,
          lastActivityAt: now,
          turns: [{ key: launch.key }],
        });
        active.set(key, existing);
      },
      sendTriage: async (sessionId, key, text) => {
        prompts.push(text);
        for (const item of active.values()) {
          const s = item.sessions.find((x) => x.id === sessionId);
          if (s) {
            s.state = "running";
            s.turns.push({ key });
          }
        }
      },
      settleTriage: async (item, options) => {
        for (const [k, v] of active.entries()) {
          if (v.workspaceId === item.workspaceId) {
            v.settled = options ?? {};
            active.delete(k);
          }
        }
      },
    });

    const makeProject = (machineId: string): TriageProject => ({
      repo: "o/r",
      trunk: "main",
      dryRun: opts.dryRun ?? false,
      pause: "off",
      triage: defaultTriage(opts.triage),
      joinTriage: true,
      settings: { asks: opts.asks ?? 2, retries: opts.retries ?? 1 },
      forge,
      sessions: sessions(machineId),
    });

    const runner = new TriageRunner({ log: (m) => logs.push(m), wait: async () => {}, now: () => now });
    const finishLatest = (machineId: string, issueNum: number, outcome: Outcome, report = "核实说明") => {
      const item = active.get(`${machineId}:${issueNum}`)!;
      const s = item.sessions.at(-1)!;
      s.state = "ended";
      s.turns.at(-1)!.outcome = outcome;
      s.turns.at(-1)!.report = report;
    };

    return { issues, active, logs, prompts, runner, makeProject, finishLatest, advance: (ms: number) => { now += ms; } };
  }

  const batch = (count: number): FakeIssue[] => Array.from({ length: count }, (_, i) => ({
    ...candidate({ number: i + 1 }), claims: [], comments: [],
  }));
  const ctx = { machine: { id: "m1", name: "一号机" }, pause: "off" as const };
  const verdict = (issue: number) => ({ issue, decision: "queue" as const, severity: "p1" as const, report: `证据 ${issue}` });

  it("41 张按 20、20、1 共用会话，跨页累计放行上限，逐张保留报告", async () => {
    assert.equal(defaultTriage().batchSize, 20);
    for (const batchSize of [0, 21, 1.5]) assert.equal(teamSchema.safeParse({ triage: { batchSize } }).success, false);
    const h = harness(batch(41), { triage: { dailyLimit: 21 } });
    const p = h.makeProject("m1");
    await h.runner.round(p, ctx);
    for (const first of [1, 21, 41]) {
      assert.equal(h.active.size, 1);
      const { mark, sessions } = h.active.get(`m1:${first}`)!;
      const issues = [mark, ...mark.others ?? []].map((m) => m.issue);
      assert.deepEqual(issues, Array.from({ length: Math.min(20, 42 - first) }, (_, i) => i + first));
      assert.equal(sessions.length, 1);
      for (const n of issues) assert.equal(h.runner.viewOf(p.repo, n)?.sessionId, sessions[0]!.id);
      h.finishLatest("m1", first, issues.length === 1 ? { kind: "triage", decision: "skip", severity: "low" }
        : { kind: "triageBatch", results: issues.map(verdict).reverse() });
      await h.runner.round(p, ctx);
    }
    assert.equal(h.prompts.length, 3);
    assert.equal(h.active.size, 0);
    for (const [n, i] of h.issues) {
      assert.equal(i.comments.length, 1);
      assert.ok(i.labels["auto:bug-triaged"]);
      assert.ok(i.labels[n <= 21 ? "auto:queued" : n <= 40 ? "auto:bug-pending" : "auto:bug-skipped"]);
      if (n <= 40) assert.ok(i.comments[0]!.includes(`证据 ${n}`));
    }
  });

  it("部分结果只追问缺项，重启后只重试未完成的编号，外部单和已完成单不受影响", async () => {
    const h = harness(batch(3), { asks: 1, retries: 1 });
    const p = h.makeProject("m1");
    await h.runner.round(p, ctx);
    h.finishLatest("m1", 1, { kind: "triageBatch", results: [verdict(1), verdict(99)] });
    await h.runner.round(p, ctx);
    assert.match(h.prompts[1]!, /#2、#3/);
    assert.doesNotMatch(h.prompts[1]!, /#1\b/);
    assert.equal(h.runner.viewOf(p.repo, 1), undefined);
    const resumed = new TriageRunner({ log: () => {}, wait: async () => {}, now: () => BASE_NOW + 100 });
    h.finishLatest("m1", 1, { kind: "triageBatch", results: [verdict(1), verdict(2)] });
    await resumed.round(p, ctx);
    assert.match(h.prompts[2]!, /#3/);
    assert.doesNotMatch(h.prompts[2]!, /#[12]\b/);
    h.finishLatest("m1", 1, { kind: "triageBatch", results: [verdict(3)] });
    await resumed.round(p, ctx);
    assert.equal(h.active.size, 0);
    assert.deepEqual([...h.issues.values()].map((i) => i.comments.length), [1, 1, 1]);
  });

  it("准备工作树期间有人接管，只启动仍有效的单，写回时再检查余下各单", async () => {
    const h = harness(batch(5), { triage: { dailyLimit: 2, prompt: "请核实主干代码。" } });
    const p = h.makeProject("m1");
    p.sessions.prepareTriage = async () => { h.issues.get(1)!.labels["auto:queued"] = BASE_NOW; };
    await h.runner.round(p, ctx);
    assert.equal(h.runner.viewOf(p.repo, 1), undefined);
    assert.equal(h.issues.get(1)!.claims.length, 0);
    assert.doesNotMatch(h.prompts[0]!, /#1\b/);
    assert.match(h.prompts[0]!, /#2、#3、#4、#5/);
    const write = p.forge.triageResult!;
    p.forge.triageResult = async (...args) => {
      await write(...args);
      if (args[0] === 2) {
        h.issues.get(3)!.labels["auto:queued"] = BASE_NOW;
        h.issues.get(4)!.entryLabels = {};
        p.forge.triageDailyCount = async () => 2;
      }
    };
    h.finishLatest("m1", 1, { kind: "triageBatch", results: [1, 2, 3, 4, 5].map(verdict) });
    await h.runner.round(p, ctx);
    assert.deepEqual([...h.issues.values()].map((i) => i.comments.length), [0, 1, 0, 0, 1]);
    assert.equal(h.issues.get(5)!.triage[0]!.downgraded, "daily_limit");
    assert.ok([...h.issues.values()].every((i) => !i.labels["auto:bug-triaging"] && !i.claims.length));
  });

  it("多机抢批次，逐张复核归属、关闭、人工接管，仅剩的单仍能落结论", async () => {
    const h = harness(batch(5), { triage: { batchSize: 4 } });
    const p = h.makeProject("m1");
    const other = h.makeProject("m2");
    const second = new TriageRunner({ log: () => {}, wait: async () => {}, now: () => BASE_NOW });
    await Promise.all([h.runner.round(p, ctx), second.round(other, { ...ctx, machine: { id: "m2", name: "二" } })]);
    assert.equal(h.active.size, 1);
    assert.equal(h.active.get("m1:1")!.mark.others!.length, 3);
    h.issues.get(1)!.open = false;
    h.issues.get(2)!.labels["auto:queued"] = BASE_NOW;
    h.issues.get(3)!.claims[0]!.machine = "m2";
    h.finishLatest("m1", 1, { kind: "triageBatch", results: [1, 2, 3, 4, 5].map(verdict) });
    await h.runner.round(p, ctx);
    assert.deepEqual([...h.issues.values()].map((i) => i.comments.length), [0, 0, 0, 1, 0]);
    assert.ok(h.issues.get(3)!.labels["auto:bug-triaging"]);
    assert.ok(h.active.has("m1:5"));
  });

  it("多机并发抢同一张 Bug 单：只有编号最小的获胜并启动分诊，落选清掉认领", async () => {
    const h = harness([{ number: 10, title: "崩溃", open: true, entryLabels: { "auto:qa": BASE_NOW - 1000 }, labels: { "auto:qa": BASE_NOW - 1000 }, triage: [], claims: [], comments: [] }]);
    const p1 = h.makeProject("m1");
    const p2 = h.makeProject("m2");
    await Promise.all([
      h.runner.round(p1, { machine: { id: "m1", name: "一号机" }, pause: "off" }),
      h.runner.round(p2, { machine: { id: "m2", name: "二号机" }, pause: "off" }),
    ]);
    assert.equal(h.active.size, 1);
    assert.ok(h.issues.get(10)!.labels["auto:bug-triaging"] !== undefined);
    // 获胜者完成后自动打上 auto:queued 并清理认领评论
    const winner = [...h.active.keys()][0]!.split(":")[0]!;
    h.finishLatest(winner, 10, { kind: "triage", decision: "queue", severity: "p0" }, "主干崩溃已核实");
    await h.runner.round(winner === "m1" ? p1 : p2, { machine: { id: winner, name: winner }, pause: "off" });
    assert.ok(h.issues.get(10)!.labels["auto:bug-triaged"] !== undefined);
    assert.ok(h.issues.get(10)!.labels["auto:queued"] !== undefined);
    assert.equal(h.issues.get(10)!.labels["auto:bug-triaging"], undefined);
    assert.equal(h.issues.get(10)!.claims.length, 0);
    assert.equal(h.issues.get(10)!.triage.at(-1)?.autoQueued, true);
  });

  it("超每日放行上限与仅建议模式均降级为 auto:bug-pending，skip 打 auto:bug-skipped 不关单", async () => {
    const h1 = harness(
      [{ number: 11, title: "超限单", open: true, entryLabels: { "auto:bug": BASE_NOW - 1000 }, labels: { "auto:bug": BASE_NOW - 1000 }, triage: [], claims: [], comments: [] }],
      { dailyUsed: 3, triage: { mode: "auto", dailyLimit: 3 } },
    );
    const p1 = h1.makeProject("m1");
    await h1.runner.round(p1, { machine: { id: "m1", name: "一号机" }, pause: "off" });
    h1.finishLatest("m1", 11, { kind: "triage", decision: "queue", severity: "p1" }, "真实报错");
    await h1.runner.round(p1, { machine: { id: "m1", name: "一号机" }, pause: "off" });
    assert.ok(h1.issues.get(11)!.labels["auto:bug-triaged"] !== undefined);
    assert.ok(h1.issues.get(11)!.labels["auto:bug-pending"] !== undefined);
    assert.equal(h1.issues.get(11)!.labels["auto:queued"], undefined);
    assert.equal(h1.issues.get(11)!.triage.at(-1)?.downgraded, "daily_limit");

    const h2 = harness(
      [{ number: 12, title: "极端连点", open: true, entryLabels: { "auto:qa": BASE_NOW - 1000 }, labels: { "auto:qa": BASE_NOW - 1000 }, triage: [], claims: [], comments: [] }],
      { triage: { mode: "auto" } },
    );
    const p2 = h2.makeProject("m1");
    await h2.runner.round(p2, { machine: { id: "m1", name: "一号机" }, pause: "off" });
    h2.finishLatest("m1", 12, { kind: "triage", decision: "skip", severity: "low" }, "极端非正常操作，性价比低");
    await h2.runner.round(p2, { machine: { id: "m1", name: "一号机" }, pause: "off" });
    assert.ok(h2.issues.get(12)!.labels["auto:bug-triaged"] !== undefined);
    assert.ok(h2.issues.get(12)!.labels["auto:bug-skipped"] !== undefined);
    assert.equal(h2.issues.get(12)!.open, true);
  });

  it("malformed 自动追问，主模型限额自动切备用模型，全耗尽转 auto:bug-pending", async () => {
    const fallback: Agent = { model: "claude/sonnet", account: "claude" };
    const h = harness(
      [{ number: 13, title: "边界问题", open: true, entryLabels: { "auto:bug": BASE_NOW - 1000 }, labels: { "auto:bug": BASE_NOW - 1000 }, triage: [], claims: [], comments: [] }],
      { triage: { mode: "auto", fallback: { model: fallback.model } }, asks: 1, retries: 0 },
    );
    const p = h.makeProject("m1");
    const ctx = { machine: { id: "m1", name: "一号机" }, pause: "off" as const };
    await h.runner.round(p, ctx);
    // 第 1 次 malformed → 原会话自动追问
    h.finishLatest("m1", 13, { kind: "malformed" }, "忘记输出 JSON");
    await h.runner.round(p, ctx);
    assert.equal(h.active.get("m1:13")!.sessions.length, 1);
    assert.equal(h.active.get("m1:13")!.sessions[0]!.turns.length, 2);
    // 追问后撞限额 → 切换到备用模型新会话
    const s0 = h.active.get("m1:13")!.sessions[0]!;
    s0.state = "quota";
    s0.quotaUntil = BASE_NOW + 30 * MINUTE;
    await h.runner.round(p, ctx);
    assert.equal(h.active.get("m1:13")!.sessions.length, 2);
    assert.ok(h.active.get("m1:13")!.sessions[1]!.turns[0]!.key.includes("/fallback/0"));
    // 备用模型正常给出 P2 ask 结论 → 打 auto:bug-pending
    h.finishLatest("m1", 13, { kind: "triage", decision: "ask", severity: "p2" }, "设计稿对齐偏差");
    await h.runner.round(p, ctx);
    assert.ok(h.issues.get(13)!.labels["auto:bug-triaged"] !== undefined);
    assert.ok(h.issues.get(13)!.labels["auto:bug-pending"] !== undefined);
    assert.equal(h.issues.get(13)!.triage.at(-1)?.severity, "p2");
  });

  it("关闭期间的旧单重新开启后补查，人工排除和已有结论不会被重复认领", async () => {
    const h = harness([
      { ...candidate({ number: 1, labels: { "auto:bug-triaged": 1 } }), claims: [], comments: [] },
      { ...candidate({ number: 2, entryLabels: { "auto:qa": 1 } }), claims: [], comments: [] },
    ]);
    const p = h.makeProject("m1");
    const ctx = { machine: { id: "m1", name: "一号机" }, pause: "off" as const };
    p.triage.mode = "off";
    await h.runner.round(p, ctx);
    assert.equal(h.active.size, 0);
    p.triage.mode = "auto";
    await h.runner.round(p, ctx);
    assert.ok(h.active.has("m1:2"));
    h.finishLatest("m1", 2, { kind: "triage", decision: "ask", severity: "p2" });
    await h.runner.round(p, ctx);
    const issue = h.issues.get(2)!;
    delete issue.labels["auto:bug-pending"];
    delete issue.labels["auto:bug-triaged"];
    issue.entryLabels["auto:qa"] = BASE_NOW + 1;
    await h.runner.round(p, ctx);
    assert.equal(h.active.size, 0);
    issue.retriageAt = BASE_NOW + 2;
    const p2 = h.makeProject("m2");
    await Promise.all([h.runner.round(p, ctx), h.runner.round(p2, { ...ctx, machine: { id: "m2", name: "二号机" } })]);
    assert.equal(h.active.size, 1);
    assert.equal([...h.active.values()][0]?.mark.triggerAt, issue.retriageAt);
    assert.equal(h.issues.get(1)!.claims.length, 0);
  });

  it("抢单期间人工排除、移除入口或出现结论时放弃认领", async () => {
    for (const change of [
      (i: FakeIssue) => { i.labels["auto:bug-triaged"] = BASE_NOW; },
      (i: FakeIssue) => { i.entryLabels = {}; },
      (i: FakeIssue) => { i.triage.push({ decision: "skip", severity: "low", machine: "m2", triggerAt: 1, at: BASE_NOW }); },
    ]) {
      const h = harness([{ ...candidate(), claims: [], comments: [] }]);
      const runner = new TriageRunner({ log: () => {}, wait: async () => change(h.issues.get(10)!), now: () => BASE_NOW });
      await runner.round(h.makeProject("m1"), { machine: { id: "m1", name: "一号机" }, pause: "off" });
      assert.equal(h.active.size, 0);
      assert.equal(h.issues.get(10)!.claims.length, 0);
    }
  });

  it("发结论后断网，恢复时只补标签，不再发评论或把最后一个放行名额降级", async () => {
    const h = harness([{ ...candidate(), claims: [], comments: [] }], { triage: { dailyLimit: 1 } });
    const p = h.makeProject("m1");
    const ctx = { machine: { id: "m1", name: "一号机" }, pause: "off" as const };
    await h.runner.round(p, ctx);
    h.finishLatest("m1", 10, { kind: "triage", decision: "queue", severity: "p1" });
    const write = p.forge.label;
    p.forge.label = async () => { throw new Error("断网"); };
    await h.runner.round(p, ctx);
    const issue = h.issues.get(10)!;
    assert.equal(issue.comments.length, 1);
    assert.equal(issue.labels["auto:bug-triaged"], undefined);
    p.forge.label = write;
    await h.runner.round(p, ctx);
    assert.equal(issue.comments.length, 1);
    assert.ok(issue.labels["auto:queued"] !== undefined);
    assert.ok(issue.labels["auto:bug-triaged"] !== undefined);
    assert.equal(issue.labels["auto:bug-pending"], undefined);
    assert.equal(h.active.size, 0);
  });

  it("分诊失败转待拍板，不能加已分诊标签", async () => {
    const h = harness([{ ...candidate(), claims: [], comments: [] }], { asks: 0, retries: 0 });
    const p = h.makeProject("m1");
    const ctx = { machine: { id: "m1", name: "一号机" }, pause: "off" as const };
    await h.runner.round(p, ctx);
    h.finishLatest("m1", 10, { kind: "malformed" });
    await h.runner.round(p, ctx);
    assert.ok(h.issues.get(10)!.labels["auto:bug-pending"] !== undefined);
    assert.equal(h.issues.get(10)!.labels["auto:bug-triaged"], undefined);
  });

  it("只读试跑不改标签、不发认领评论、不开会话", async () => {
    const h = harness(
      [{ number: 14, title: "试跑单", open: true, entryLabels: { "auto:qa": BASE_NOW - 1000 }, labels: { "auto:qa": BASE_NOW - 1000 }, triage: [], claims: [], comments: [] }],
      { dryRun: true },
    );
    await h.runner.round(h.makeProject("m1"), { machine: { id: "m1", name: "一号机" }, pause: "off" });
    assert.equal(h.active.size, 0);
    assert.equal(h.issues.get(14)!.claims.length, 0);
    assert.equal(h.issues.get(14)!.labels["auto:bug-triaging"], undefined);
    assert.ok(h.logs.some((l) => l.includes("[只读]") && l.includes("#14")));
  });
});

it("triage 模块不引用编程工具适配器和 Electron", () => {
  const imports = [...readFileSync("server/triage.ts", "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
  for (const p of imports) {
    assert.doesNotMatch(p, /tools\/|github\.ts|gitlab\.ts|electron/, `triage.ts 不应引用 ${p}`);
  }
});
