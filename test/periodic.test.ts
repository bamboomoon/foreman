import assert from "node:assert/strict";
import { describe, it, test } from "node:test";
import { completeJobs, parseRecord, Periodic, renderRecord, withRun, type PeriodicProject, type Run } from "../server/periodic.ts";
import type { Forge, RunClaim } from "../server/forge/forge.ts";
import { QUOTA_RESUME_BUFFER, type Session } from "../server/model.ts";
import type { LocalRun, RunMark, Sessions } from "../server/sessions/sessions.ts";
import { fillJob, JOB_TEMPLATES, latestSlot, nextSlot, scheduleText, unknownJobPlaceholders } from "../shared/jobs.ts";
import { teamSchema, type Job } from "../shared/settings.ts";

const HOUR = 3_600_000;
const START = Date.UTC(2027, 0, 1);
const job = (over: Partial<Job> = {}): Job => ({
  id: "qa", name: "每日 QA", enabled: true, days: [0, 1, 2, 3, 4, 5, 6], time: "03:00", timezone: "UTC", skipUnchanged: false,
  model: "a/m", prompt: "查 {{changes}}", timeoutMinutes: 120, issue: 5, since: START, ...over,
});
const at = (iso: string) => Date.parse(iso);

describe("定时任务的时间", () => {
  const shanghai = { days: [1, 3], time: "03:00", timezone: "Asia/Shanghai" };
  it("按设置的时区和星期算，和机器在哪无关", () => {
    // 2026-12-23 是周三，上海 03:00 是前一天 19:00 UTC
    assert.equal(latestSlot(shanghai, at("2026-12-22T19:00:00Z")), at("2026-12-22T19:00:00Z"));
    assert.equal(latestSlot(shanghai, at("2026-12-22T18:59:59Z")), at("2026-12-20T19:00:00Z"));
    assert.equal(nextSlot(shanghai, at("2026-12-22T19:00:00Z")), at("2026-12-27T19:00:00Z"));
  });
  it("夏令时切换后还是当地的那个钟点", () => {
    const newYork = { days: [0, 1, 2, 3, 4, 5, 6], time: "03:30", timezone: "America/New_York" };
    assert.equal(latestSlot(newYork, at("2027-03-13T12:00:00Z")), at("2027-03-13T08:30:00Z"));
    assert.equal(latestSlot(newYork, at("2027-03-14T12:00:00Z")), at("2027-03-14T07:30:00Z"));
  });
  it("写成一句话", () => {
    assert.equal(scheduleText({ ...shanghai, days: [0, 3, 1] }), "每周一、三、日 03:00");
    assert.equal(scheduleText(job()), "每天 03:00");
  });
});

describe("定时任务的设置", () => {
  it("模板都能直接保存；写错的占位符、时间和时区不能", () => {
    const full = JOB_TEMPLATES.map((t) => job({ ...t }));
    assert.equal(teamSchema.safeParse({ jobs: full }).success, true);
    for (const wrong of [{ prompt: "{{isue}}" }, { time: "25:00" }, { timezone: "火星" }, { days: [] }, { name: " " }]) {
      assert.equal(teamSchema.safeParse({ jobs: [{ ...job(), ...wrong }] }).success, false, JSON.stringify(wrong));
    }
    assert.equal(teamSchema.safeParse({ jobs: [job(), job()] }).success, false);
    for (const t of JOB_TEMPLATES) assert.deepEqual(unknownJobPlaceholders(t.prompt), []);
    assert.equal(fillJob("{{ repo }} {{head}}", { repo: "o/r", head: "{{repo}}", trunk: "", changes: "", since: "", branch: "" }), "o/r {{repo}}");
  });
  it("保存时建记录 Issue，只建一次；刚启用或改了时间才重新开始算", async () => {
    let created = 0;
    const create = async () => 10 + created++;
    const [first] = await completeJobs([job({ enabled: false, issue: 99 })], [], create, 1);
    assert.deepEqual([first!.issue, first!.since], [10, 1]);
    const [renamed] = await completeJobs([{ ...first!, name: "改名", issue: undefined }], [first!], create, 2);
    assert.deepEqual([renamed!.issue, renamed!.since, created], [10, 1, 1]);
    const [enabled] = await completeJobs([{ ...renamed!, enabled: true }], [renamed!], create, 3);
    assert.equal(enabled!.since, 3);
    assert.equal((await completeJobs([{ ...enabled!, prompt: "x" }], [enabled!], create, 4))[0]!.since, 3);
    assert.equal((await completeJobs([{ ...enabled!, time: "04:00" }], [enabled!], create, 5))[0]!.since, 5);
    // 只读试跑：不往平台上建东西
    assert.equal((await completeJobs([job()], [], undefined, 6))[0]!.issue, undefined);
  });
});

describe("记录 Issue", () => {
  const run = (slot: number, over: Partial<Run> = {}): Run => ({ slot, status: "ok", machine: "m", by: "甲", startedAt: slot, endedAt: slot + 1, ...over });
  it("写进去再读出来不变，说明里引用标记也一样", () => {
    const record = { last: { head: "abc", at: 1 }, runs: [run(1, { report: "见 <!-- foreman:run {} --> 和 --> 结尾" })] };
    assert.deepEqual(parseRecord(renderRecord(job(), record)), record);
    assert.throws(() => parseRecord("别的内容"));
  });
  it("同一次再写是更新，只留最近 10 次；更早没跑完的算失败", () => {
    let record = withRun({ runs: [] }, run(1, { status: "running" }));
    record = withRun(record, run(2, { status: "running" }));
    assert.deepEqual(record.runs.map((r) => r.status), ["running", "failed"]);
    record = withRun(record, run(2), "head2");
    assert.deepEqual([record.runs[0]!.status, record.last], ["ok", { head: "head2", at: 2 }]);
    for (let i = 3; i < 20; i++) record = withRun(record, run(i, { status: "failed" }), "x");
    assert.deepEqual([record.runs.length, record.last!.head], [10, "head2"]);
  });
});

// ---- 多台机器随机模拟 ----

class Crash extends Error {}

interface FakeRun { mark: RunMark; session?: Session; ends: number; ending: "finished" | "crashed" | "question" | "hang" | "quota"; clean: boolean; settled: boolean }

class Sim {
  now = START;
  comments: RunClaim[] = [];
  body = renderRecord({ id: "qa", name: "每日 QA" }, { runs: [] });
  labels = new Set<string>();
  /** 每一次运行由谁开过会话 */
  started = new Map<number, Set<string>>();
  ids = 0;
  chaos = true;
  private seed: number;

  constructor(seed: number) {
    this.seed = seed * 7919 + 1;
  }

  random(): number {
    this.seed = (this.seed * 1103515245 + 12345) % 2147483648;
    return this.seed / 2147483648;
  }

  /** 每次读写前后都可能让别的机器插进来，也可能崩溃 */
  async io<T>(work: () => T): Promise<T> {
    await this.yield();
    if (this.chaos && this.random() < 0.02) throw new Crash("之前崩溃");
    const result = work();
    await this.yield();
    if (this.chaos && this.random() < 0.02) throw new Crash("之后崩溃");
    return result;
  }

  async yield(): Promise<void> {
    for (let i = Math.floor(this.random() * 6); i > 0; i--) await Promise.resolve();
  }
}

type Mutate = (forge: Forge, sessions: Sessions, machine: string) => void;

class Machine {
  readonly id: string;
  runs: FakeRun[] = [];
  periodic!: Periodic;
  readonly project: PeriodicProject;
  private readonly sim: Sim;

  constructor(id: string, sim: Sim, mutate?: Mutate) {
    this.id = id;
    this.sim = sim;
    const forge = {
      issueBody: () => sim.io(() => sim.body),
      setIssueBody: (_n: number, body: string) => sim.io(() => void (sim.body = body)),
      label: (_n: number, add: string[], remove: string[]) => sim.io(() => { add.forEach((l) => sim.labels.add(l)); remove.forEach((l) => sim.labels.delete(l)); }),
      runClaims: () => sim.io(() => structuredClone(sim.comments)),
      claimRun: (_n: number, machine: { id: string }, slot: number) => sim.io(() => void sim.comments.push({ id: ++sim.ids, machine: machine.id, slot })),
      dropRunClaims: (ids: number[]) => sim.io(() => void (sim.comments = sim.comments.filter((c) => !ids.includes(c.id)))),
    } as unknown as Forge;
    const sessions = {
      trunkHead: () => sim.io(() => "head"),
      runs: () => sim.io(() => this.runs.filter((r) => !r.settled).map((r): LocalRun => ({ mark: r.mark, workspaceId: "w", clean: r.clean, ...(r.session && { session: structuredClone(this.progress(r)) }) }))),
      startRun: async (mark: RunMark) => {
        let run = this.runs.find((r) => r.mark.slot === mark.slot);
        if (!run) {
          const p = sim.random();
          run = { mark, ends: sim.now + sim.random() * 5 * HOUR, ending: p < 0.6 ? "finished" : p < 0.7 ? "crashed" : p < 0.8 ? "question" : p < 0.9 ? "quota" : "hang", clean: sim.random() < 0.9, settled: false };
          await sim.io(() => this.runs.push(run!));
        }
        await sim.io(() => {
          if (run!.session) return;
          sim.started.set(mark.slot, (sim.started.get(mark.slot) ?? new Set()).add(id));
          run!.session = { id: `${id}/${mark.slot}`, role: "writer", state: "running", startedAt: sim.now, lastActivityAt: sim.now, turns: [{ key: "k" }] };
        });
      },
      stop: (session: string) => sim.io(() => {
        const run = this.runs.find((r) => r.session?.id === session)!;
        run.session = { ...run.session!, stopRequestedAt: sim.now, state: "ended", turns: [{ key: "k", outcome: { kind: "crashed" } }] };
      }),
      resume: (session: string) => sim.io(() => {
        const run = this.runs.find((r) => r.session?.id === session);
        if (!run?.session || run.session.state !== "quota") return;
        run.session = { ...run.session, state: "running", lastActivityAt: sim.now };
        delete run.session.quotaUntil;
        run.ends = sim.now + HOUR;
      }),
      settleRun: ({ mark, clean }: LocalRun) => sim.io(() => {
        const run = this.runs.find((r) => r.mark.slot === mark.slot)!;
        assert.ok(run.clean || !clean, "归档了没推送的内容");
        run.settled = true;
      }),
    } as unknown as Sessions;
    mutate?.(forge, sessions, id);
    this.project = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job()], joinJobs: true, forge, sessions };
    this.restart();
  }

  /** 内存里的东西都没了 */
  restart(): void {
    this.periodic = new Periodic({ log: () => {}, now: () => this.sim.now, wait: () => this.sim.yield() });
  }

  private progress(run: FakeRun): Session {
    const s = run.session!;
    if (s.state === "ended" || s.state === "quota" || this.sim.now < run.ends || run.ending === "hang") return s;
    if (run.ending === "quota") {
      run.ending = "finished";
      return (run.session = { ...s, state: "quota", quotaUntil: this.sim.now + this.sim.random() * 40 * HOUR });
    }
    return (run.session = { ...s, state: "ended", lastActivityAt: this.sim.now, turns: [{ key: "k", outcome: { kind: run.ending } }] });
  }

  async round(): Promise<void> {
    try {
      await this.periodic.round(this.project, { machine: { id: this.id, name: this.id }, pause: "off" });
    } catch (error) {
      if (!(error instanceof Crash)) throw error;
    }
  }
}

async function simulate(seed: number, mutate?: Mutate): Promise<void> {
  const sim = new Sim(seed);
  const machines = Array.from({ length: 1 + (seed % 4) }, (_, i) => new Machine(`m${i}`, sim, mutate));
  const offline = new Map<Machine, number>();
  const step = async () => {
    sim.now += HOUR / 2;
    await Promise.all(machines.map(async (m) => {
      if (sim.now < (offline.get(m) ?? 0)) return;
      if (sim.chaos && sim.random() < 0.05) m.restart();
      if (sim.chaos && sim.random() < 0.03) offline.set(m, sim.now + sim.random() * 40 * HOUR);
      else await m.round();
    }));
    for (const [slot, by] of sim.started) assert.equal(by.size, 1, `${new Date(slot).toISOString()} 这一次跑了 ${by.size} 遍`);
  };
  for (let i = 0; i < 48 * 8; i++) await step();
  // 之后不再出故障：每一次都要跑，而且都要收尾
  sim.chaos = false;
  offline.clear();
  for (let i = 0; i < 48 * 5; i++) await step();
  for (let days = 1; days < 4; days++) assert.ok(sim.started.has(latestSlot(job(), sim.now - days * 24 * HOUR)!), "到点没有跑");
  // 停在两次之间，等最后一次收尾
  machines.forEach((m) => (m.project.jobs = [job({ enabled: false })]));
  for (let i = 0; i < 48 * 3; i++) await step();
  assert.deepEqual(sim.comments, [], "留下了认领评论");
  for (const m of machines) assert.ok(m.runs.every((r) => r.settled), "有工作区没有收尾");
  const { runs } = parseRecord(sim.body);
  assert.ok(runs.length > 0 && runs.every((r) => ["ok", "failed"].includes(r.status)), "有运行没有结果");
  assert.equal(sim.labels.has("auto:quota"), false);
  assert.equal(sim.labels.has("auto:failed"), runs[0]!.status === "failed", "标签和最近一次的结果不一致");
}

test("定时任务限额到点自动续跑，暂停时不自动续跑", async () => {
  let now = START + 3 * HOUR;
  const quotaUntil = now + HOUR;
  const resumed: string[] = [];
  let body = renderRecord(job(), { runs: [{ slot: START + 3 * HOUR, status: "running", machine: "m", by: "甲", startedAt: START + 3 * HOUR }] });
  const labels = new Set<string>();
  const forge = {
    issueBody: async () => body,
    setIssueBody: async (_n: number, b: string) => { body = b; },
    label: async (_n: number, add: string[], remove: string[]) => { add.forEach((l) => labels.add(l)); remove.forEach((l) => labels.delete(l)); },
    runClaims: async () => [],
    dropRunClaims: async () => {},
  } as unknown as Forge;
  const run: LocalRun = {
    mark: { job: "qa", name: "每日 QA", issue: 5, slot: START + 3 * HOUR, head: "h", timeout: 2 * HOUR },
    workspaceId: "w",
    clean: true,
    session: { id: "s1", role: "writer", state: "quota", quotaUntil, startedAt: START + 3 * HOUR, lastActivityAt: now, turns: [{ key: "k" }] },
  };
  const sessions = {
    runs: async () => [run],
    resume: async (id: string) => { resumed.push(id); },
  } as unknown as Sessions;
  const project: PeriodicProject = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job({ enabled: false })], joinJobs: true, forge, sessions };
  const periodic = new Periodic({ log: () => {}, now: () => now, wait: async () => {} });

  // 未到恢复时间 + 缓冲：打 auto:quota 但不续跑
  now = quotaUntil + QUOTA_RESUME_BUFFER - 1;
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "off" });
  assert.equal(labels.has("auto:quota"), true);
  assert.deepEqual(resumed, []);

  // 到点但本机全部暂停：不续跑
  now = quotaUntil + QUOTA_RESUME_BUFFER;
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "all" });
  assert.deepEqual(resumed, []);

  // 到点且不接新单模式：已在运行的定时任务照常自动续跑
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "drain" });
  assert.deepEqual(resumed, ["s1"]);

  // 到点且未暂停：自动续跑
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "off" });
  assert.deepEqual(resumed, ["s1", "s1"]);
});

test("定时任务支持无结论自动追问、异常中断自动续跑，并透传失败原因与阶段", async () => {
  const now = START + 3 * HOUR;
  const slot = START + 3 * HOUR;
  const baseKey = `job:qa/${slot}`;
  let body = renderRecord(job(), { runs: [{ slot, status: "running", machine: "m", by: "甲", startedAt: slot }] });
  const labels = new Set<string>();
  const sent: Array<{ session: string; key: string; text: string }> = [];
  const settled: Array<{ keep?: boolean }> = [];
  let kept: Record<string, { slot: number; workspaceId: string; sessionId?: string }> = {};
  let active: LocalRun | undefined = {
    mark: { job: "qa", name: "每日 QA", issue: 5, slot, head: "h", timeout: 2 * HOUR },
    workspaceId: "w1",
    clean: true,
    session: { id: "s1", role: "writer", state: "ended", startedAt: slot, lastActivityAt: now, turns: [{ key: baseKey, outcome: { kind: "crashed" }, report: "工具连接断开" }] },
  };
  const forge = {
    issueBody: async () => body,
    setIssueBody: async (_n: number, b: string) => { body = b; },
    label: async (_n: number, add: string[], remove: string[]) => { add.forEach((l) => labels.add(l)); remove.forEach((l) => labels.delete(l)); },
    runClaims: async () => [],
    dropRunClaims: async () => {},
  } as unknown as Forge;
  const sessions = {
    runs: async () => (active ? [active] : []),
    failedRuns: async () => kept,
    sendRun: async (session: string, key: string, text: string) => {
      sent.push({ session, key, text });
      active = { ...active!, session: { ...active!.session!, state: "running", turns: [...active!.session!.turns, { key }] } };
    },
    settleRun: async (_run: LocalRun, options?: { keep?: boolean }) => {
      settled.push(options ?? {});
      if (options?.keep && active) kept = { qa: { slot, workspaceId: active.workspaceId, ...(active.session?.id && { sessionId: active.session.id }) } };
      active = undefined;
    },
  } as unknown as Sessions;
  const project: PeriodicProject = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job({ enabled: false })], joinJobs: true, settings: { retries: 1, asks: 1 }, forge, sessions };
  const periodic = new Periodic({ log: () => {}, now: () => now, wait: async () => {} });

  // 全部暂停时不发续跑，也不提前判死
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "all" });
  assert.equal(sent.length, 0);
  assert.equal(settled.length, 0);

  // 不接新单模式下已在运行的任务照常自动续跑第 1 次，卡片立即可见阶段与会话
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "drain" });
  assert.deepEqual(sent.map((s) => s.key), [`${baseKey}/retry/1`]);
  let [card] = periodic.cards([project], now);
  assert.equal(card!.phase, "自动续跑第 1 次");
  assert.equal(card!.sessionId, "s1");
  assert.equal(card!.canRun, false);

  // 续跑后结束但未按格式给结论 -> 不接新单模式下也照常触发第 1 次自动追问
  active = {
    ...active!,
    session: {
      ...active!.session!,
      state: "ended",
      turns: [
        { key: baseKey, outcome: { kind: "crashed" } },
        { key: `${baseKey}/retry/1`, outcome: { kind: "malformed" }, report: "已经核对完成" },
      ],
    },
  };
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "drain" });
  assert.deepEqual(sent.map((s) => s.key), [`${baseKey}/retry/1`, `${baseKey}/ask/1`]);
  [card] = periodic.cards([project], now);
  assert.equal(card!.phase, "自动追问第 1 次");

  // 追问后仍然无格式结论 -> 用完上限，判失败并保留工作区供排查，同时允许立即重跑
  active = {
    ...active!,
    session: {
      ...active!.session!,
      state: "ended",
      turns: [
        { key: baseKey, outcome: { kind: "crashed" } },
        { key: `${baseKey}/retry/1`, outcome: { kind: "malformed" }, report: "已经核对完成" },
        { key: `${baseKey}/ask/1`, outcome: { kind: "malformed" }, report: "忘了写 JSON" },
      ],
    },
  };
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "off" });
  assert.deepEqual(settled, [{ keep: true }]);
  assert.equal(labels.has("auto:failed"), true);
  [card] = periodic.cards([project], now);
  assert.equal(card!.last?.status, "failed");
  assert.match(card!.last?.report ?? "", /自动追问 1 次后仍未按格式给出结果/);
  assert.equal(card!.workspaceId, "w1");
  assert.equal(card!.sessionId, "s1");
  assert.equal(card!.canRun, true);
});

test("不接新单（drain）模式下到点不启动新的定时任务", async () => {
  const now = START + 3 * HOUR;
  let claimed = 0;
  let started = 0;
  const body = renderRecord(job(), { runs: [] });
  const forge = {
    issueBody: async () => body,
    setIssueBody: async () => {},
    label: async () => {},
    runClaims: async () => [],
    claimRun: async () => { claimed++; },
    dropRunClaims: async () => {},
  } as unknown as Forge;
  const sessions = {
    trunkHead: async () => "head",
    runs: async () => [],
    startRun: async () => { started++; },
    settleRun: async () => {},
  } as unknown as Sessions;
  const project: PeriodicProject = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job()], joinJobs: true, forge, sessions };
  const periodic = new Periodic({ log: () => {}, now: () => now, wait: async () => {} });

  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "drain" });
  assert.deepEqual([claimed, started], [0, 0]);
});

test("runNow 启动过程中并发触发 round() 不会重复启动第二个会话", async () => {
  const now = START + 3 * HOUR;
  let body = renderRecord(job(), { runs: [] });
  let startCalls = 0;
  let releaseStart!: () => void;
  const startGate = new Promise<void>((resolve) => (releaseStart = resolve));
  let activeRun: LocalRun | undefined;
  const forge = {
    issueBody: async () => body,
    setIssueBody: async (_n: number, b: string) => { body = b; },
    label: async () => {},
    runClaims: async () => [],
    claimRun: async () => {},
    dropRunClaims: async () => {},
  } as unknown as Forge;
  const sessions = {
    trunkHead: async () => "head",
    runs: async () => (activeRun ? [activeRun] : []),
    startRun: async (mark: LocalRun["mark"]) => {
      startCalls++;
      // 模拟 open() 已落盘工作区（session 尚未建好）期间并发进入 round()
      activeRun = { mark, workspaceId: "w1", clean: true };
      await startGate;
      activeRun = { mark, workspaceId: "w1", clean: true, session: { id: "s1", role: "writer", state: "running", startedAt: now, lastActivityAt: now, turns: [{ key: `job:${mark.job}/${mark.slot}` }] } };
    },
    settleRun: async () => {},
  } as unknown as Sessions;
  const project: PeriodicProject = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job({ enabled: false })], joinJobs: true, forge, sessions };
  const periodic = new Periodic({ log: () => {}, now: () => now, wait: async () => {} });

  const running = periodic.runNow(project, { machine: { id: "m", name: "甲" }, pause: "off" }, "qa");
  await new Promise((r) => setTimeout(r, 10));
  // 并发 round() 与二次 runNow() 都不能重复启动
  await periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "off" });
  await assert.rejects(() => periodic.runNow(project, { machine: { id: "m", name: "甲" }, pause: "off" }, "qa"), /正在启动中/);
  releaseStart();
  await running;
  assert.equal(startCalls, 1);
});

test("双击并发 runNow()（在 runs() 返回前）与 begin() 进行中并发 runNow() 均只启动一次", async () => {
  const now = START + 3 * HOUR;
  // 1) 双击并发 runNow()：首次还在 await sessions.runs() 期间，二次必须立即被 launching 拦截
  {
    let releaseRuns!: () => void;
    const runsGate = new Promise<void>((resolve) => (releaseRuns = resolve));
    let runsCalls = 0;
    let startCalls = 0;
    let body = renderRecord(job(), { runs: [] });
    const forge = {
      issueBody: async () => body,
      setIssueBody: async (_n: number, b: string) => { body = b; },
      label: async () => {},
      runClaims: async () => [],
      claimRun: async () => {},
      dropRunClaims: async () => {},
    } as unknown as Forge;
    const sessions = {
      trunkHead: async () => "head",
      runs: async () => {
        if (++runsCalls === 1) await runsGate;
        return [];
      },
      startRun: async () => { startCalls++; },
      settleRun: async () => {},
    } as unknown as Sessions;
    const project: PeriodicProject = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job({ enabled: false })], joinJobs: true, forge, sessions };
    const periodic = new Periodic({ log: () => {}, now: () => now, wait: async () => {} });

    const first = periodic.runNow(project, { machine: { id: "m", name: "甲" }, pause: "off" }, "qa");
    // 未 await 任何微任务，直接发起第二次 runNow()
    const second = periodic.runNow(project, { machine: { id: "m", name: "甲" }, pause: "off" }, "qa");
    await assert.rejects(() => second, /正在启动中/);
    assert.equal(periodic.cards([project], now)[0]!.canRun, false);
    releaseRuns();
    await first;
    assert.equal(startCalls, 1);
  }

  // 2) 到点自动 begin() 正在认领/等待期间，用户点 runNow() 必须被拦截
  {
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((resolve) => (releaseWait = resolve));
    let startCalls = 0;
    let body = renderRecord(job(), { runs: [] });
    const claims: RunClaim[] = [];
    const forge = {
      issueBody: async () => body,
      setIssueBody: async (_n: number, b: string) => { body = b; },
      label: async () => {},
      runClaims: async () => [...claims],
      claimRun: async (_n: number, machine: { id: string }, slot: number) => { claims.push({ id: claims.length + 1, machine: machine.id, slot }); },
      dropRunClaims: async () => {},
    } as unknown as Forge;
    const sessions = {
      trunkHead: async () => "head",
      runs: async () => [],
      startRun: async () => { startCalls++; },
      settleRun: async () => {},
    } as unknown as Sessions;
    const project: PeriodicProject = { repo: "o/r", trunk: "main", dryRun: false, jobs: [job({ enabled: true })], joinJobs: true, forge, sessions };
    const periodic = new Periodic({ log: () => {}, now: () => now, wait: () => waitGate });

    const roundP = periodic.round(project, { machine: { id: "m", name: "甲" }, pause: "off" });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(periodic.cards([project], now)[0]!.canRun, false);
    await assert.rejects(() => periodic.runNow(project, { machine: { id: "m", name: "甲" }, pause: "off" }, "qa"), /正在启动中/);
    releaseWait();
    await roundP;
    assert.equal(startCalls, 1);
  }
});

test("多台机器随机抢：每次只跑一遍，都有结果", async () => {
  for (let seed = 0; seed < Number(process.env["SEEDS"] ?? 60); seed++) await simulate(seed).catch((e: Error) => { throw new Error(`seed ${seed}：${e.message}`, { cause: e }); });
});

const MUTANTS: Record<string, Mutate> = {
  看不到别人的认领: (forge, _s, me) => { const { runClaims } = forge; forge.runClaims = async (n) => (await runClaims(n)).filter((c) => c.machine === me); },
  看不到已有的结果: (forge) => { const { issueBody } = forge; forge.issueBody = async (n) => renderRecord(job(), { ...parseRecord(await issueBody(n)), runs: [] }); },
  不删认领: (forge) => { forge.dropRunClaims = async () => {}; },
  归档不看有没有没推送的: (_f, sessions) => { const { runs } = sessions; sessions.runs = async () => (await runs()).map((r) => ({ ...r, clean: true })); },
  不改标签: (forge) => { forge.label = async () => {}; },
};
for (const [name, mutate] of Object.entries(MUTANTS)) {
  test(`改坏规则必须被发现：${name}`, async () => {
    for (let seed = 0; seed < 200; seed++) {
      try {
        await simulate(seed, mutate);
      } catch (error) {
        assert.ok(error instanceof assert.AssertionError, String(error));
        return;
      }
    }
    assert.fail("没有被发现");
  });
}
