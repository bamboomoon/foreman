/**
 * 多机随机模拟：几台机器共用一个假平台，驱动真实的 flow、ownership、scheduler。
 * 机器逐个动作交错执行，随时可能崩溃、断网、丢失本地数据库；人随时改标签、推代码、关单。
 * 查规则用的是 World 自己记的账（ledger、gated、sessions），不用被测代码的结论。
 */
import assert from "node:assert/strict";
import { decide } from "../server/flow.ts";
import type {
  Action, Dependency, FlowSettings, Label, Labels, Limits, Local, Outcome, PullRequest, Session, Task, Verdict,
} from "../server/model.ts";
import { ISSUE_STATUS, PR_STATUS, QUOTA_RESUME_BUFFER } from "../server/model.ts";
import { newTaskRank, plan } from "../server/scheduler.ts";
import { claimOffer } from "../server/ownership.ts";

export const MINUTE = 60_000;
export const core = { decide, plan };
export type Core = typeof core;

export function settings(over: Partial<FlowSettings> = {}): FlowSettings {
  const agent = (model: string) => ({ model, account: "main" });
  return {
    dev: agent("dev"),
    requireCi: true,
    fixConflicts: true,
    reviewers: [{ id: "a", ...agent("ra") }, { id: "b", ...agent("rb") }],
    reviewInParallel: true,
    rework: {
      enabled: true,
      rows: [{ session: "original" }, { session: "original" }, { session: "new", agent: agent("neon") }, { session: "new", agent: agent("carbon") }],
    },
    fixAttempts: 5,
    retries: 1,
    asks: 3,
    timeouts: { dev: 60 * MINUTE, rework: 45 * MINUTE, reviewers: { a: 60 * MINUTE, b: 30 * MINUTE } },
    ciGrace: 30 * MINUTE,
    archive: true,
    ...over,
  };
}

export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface SimSession extends Session {
  ref: string;
  machine: string;
  /** 程序启动或续接后还没结束 */
  driven: boolean;
  quotaUntil?: number;
}

interface Machine {
  id: string;
  up: boolean;
  online: boolean;
  draining: boolean;
  sessions: SimSession[];
  workspaces: Map<string, NonNullable<Local["workspace"]>>;
  /** 单独暂停的单子：ref -> 认领轮次 */
  paused: Map<string, number>;
  tick?: Generator<void>;
}

/** 平台上的一张单，加上模拟自己记的账 */
interface Truth {
  task: Task;
  dependsOn: number[];
  /** 每个提交通过的检查：独立于程序的进度记录 */
  gated: Map<string, { ci: boolean; passed: Set<string> }>;
  /** 本轮继续之后，真正开始过的返工 */
  reworks: Set<string>;
  /** 其中因为审核不过的 */
  rejections: Set<string>;
  /** CI 和冲突连续修了几次，中间没有审核结论，人也没评论 */
  failedFixes: Set<string>;
  handedOver: boolean;
  voidDone: boolean;
}

export interface Options {
  seed: number;
  machines: number;
  settings?: FlowSettings;
  limits?: Limits;
  core?: Core;
}

export class World {
  now = 1_000_000;
  readonly rand: () => number;
  readonly truths = new Map<string, Truth>();
  readonly machines: Machine[];
  readonly settings: FlowSettings;
  readonly limits: Limits;
  readonly core: Core;
  readonly log: string[] = [];
  /** 各种情况实际发生的次数，用来确认模拟真的走到了 */
  readonly seen = new Map<string, number>();
  private ids = 0;

  constructor(o: Options) {
    this.rand = rng(o.seed);
    this.settings = o.settings ?? settings();
    this.limits = o.limits ?? { total: 2, perProject: {} };
    this.core = o.core ?? core;
    this.machines = Array.from({ length: o.machines }, (_, i) => ({
      id: `m${i}`, up: true, online: true, draining: false, sessions: [], workspaces: new Map(), paused: new Map(),
    }));
  }

  // ---- 搭场景 ----

  addIssue(n: number, dependsOn: number[] = [], queued = true, triage?: Task["triage"]): Truth {
    const labels: Labels = queued ? { "auto:queued": this.tickClock() } : {};
    return this.add({
      ref: `issue:${n}`, project: "p", claims: [], journal: [], notes: {},
      issue: { open: true, labels, dependencies: [], hasOpenChildren: false },
      ...(triage && { triage }),
    }, dependsOn);
  }

  addPr(n: number, labelled = true): Truth {
    const truth = this.add({ ref: `pr:${n}`, project: "p", claims: [], journal: [], notes: {} }, []);
    truth.task.pr = this.newPr(n, false);
    if (labelled) truth.task.pr.labels["auto:pr"] = this.tickClock();
    return truth;
  }

  private add(task: Task, dependsOn: number[]): Truth {
    const truth: Truth = { task, dependsOn, gated: new Map(), reworks: new Set(), rejections: new Set(), failedFixes: new Set(), handedOver: false, voidDone: false };
    this.truths.set(task.ref, truth);
    return truth;
  }

  private newPr(number: number, stacked: boolean): PullRequest {
    return {
      number, state: "open", draft: false, head: `h${++this.ids}`, headAt: this.tickClock(), stacked, labels: {},
      ci: "pending", mergeable: "clean", verdicts: [], feedback: [],
    };
  }

  private tickClock(): number {
    return ++this.now;
  }

  private count(what: string): void {
    this.seen.set(what, (this.seen.get(what) ?? 0) + 1);
  }

  private note(line: string): void {
    this.log.push(`${this.now} ${line}`);
  }

  check(ok: boolean, message: string): void {
    assert.ok(ok, `${message}\n--- 最近的事 ---\n${this.log.slice(-40).join("\n")}`);
  }

  // ---- 平台给出的事实 ----

  facts(truth: Truth): Task {
    const task = structuredClone(truth.task);
    if (task.issue) task.issue.dependencies = truth.dependsOn.map((n) => this.dependency(n));
    return task;
  }

  private dependency(number: number): Dependency {
    const { task, voidDone } = this.truths.get(`issue:${number}`)!;
    return {
      number, open: task.issue!.open, notPlanned: voidDone && !task.issue!.open, doneLabel: task.issue!.labels["auto:done"] !== undefined,
      claimed: task.claims.length > 0, pr: task.pr?.state ?? "none",
    };
  }

  /** 每轮编号最小的认领；最高一轮就是现在的归属 */
  owner(task: Task): string | undefined {
    const round = Math.max(0, ...task.claims.map((c) => c.round));
    return task.claims.filter((c) => c.round === round).sort((a, b) => a.id - b.id)[0]?.machine;
  }

  local(m: Machine, ref: string): Local {
    const workspace = m.workspaces.get(ref);
    const sessions = m.sessions
      .filter((s) => s.ref === ref)
      .map(({ quotaUntil, ...s }) => ({ ...s, ...(s.state === "quota" && quotaUntil !== undefined && { quotaUntil }) }));
    return structuredClone({ sessions, ...(workspace && { workspace }) });
  }

  // ---- 一台机器的一轮 ----

  *tick(m: Machine): Generator<void> {
    const tasks = [...this.truths.values()].map((t) => this.facts(t));
    const { grants, claims } = this.core.plan(tasks, m.id, { ...this.limits, ...(m.draining && { paused: true }) });
    this.check(!m.draining || (!claims.length && !grants.length), `${m.id} 处于不接新单模式，却认领了新单或分配了继续名额`);
    // 校验新单调度优先级：被认领的新单优先级不得劣于任何同时可认领却落选的新单
    const claimedRefs = new Set(claims.map((c) => c.ref));
    const freshOffers = tasks
      .map((t) => ({ task: t, offer: claimOffer(t, m.id) }))
      .filter((x) => x.offer?.fresh);
    const chosenFresh = freshOffers.filter((x) => claimedRefs.has(x.task.ref));
    const skippedFresh = freshOffers.filter((x) => !claimedRefs.has(x.task.ref));
    for (const chosen of chosenFresh) {
      for (const skipped of skippedFresh) {
        const cr = newTaskRank(chosen.task);
        const sr = newTaskRank(skipped.task);
        this.check(cr <= sr, `${m.id} 新单优先级倒挂：认领了 ${chosen.task.ref}（rank ${cr}），却跳过了 ${skipped.task.ref}（rank ${sr}）`);
      }
    }
    yield;
    for (const { ref, offer } of claims) {
      const { task } = this.truths.get(ref)!;
      task.claims.push({ id: ++this.ids, machine: m.id, round: offer.round, fresh: offer.fresh, since: offer.since });
      if (offer.fresh && this.owner(task) === m.id) {
        const truth = this.truths.get(ref)!;
        truth.handedOver = false;
        this.recount(truth);
      }
      this.note(`${m.id} 认领 ${ref} 第 ${offer.round} 轮${offer.fresh ? "" : "（接手）"}`);
      this.count(offer.fresh ? "claim" : "takeover");
      yield;
    }
    for (const { ref } of tasks) {
      // 先读会话，再读平台
      const local = this.local(m, ref);
      const task = this.facts(this.truths.get(ref)!);
      // 前置之后又重做不算错，所以按读取那一刻判断
      const landed = this.truths.get(ref)!.dependsOn.every((n) => {
        const d = this.truths.get(`issue:${n}`)!.task;
        return d.pr?.state === "merged" || !d.issue!.open;
      });
      const taskPaused = this.isTaskPaused(m, task);
      const actions = this.core.decide(task, local, {
        machine: m.id, now: this.now, settings: this.settings, granted: grants.includes(ref), paused: false, taskPaused, quota: {},
      });
      for (const action of actions) {
        yield;
        this.check(action.type !== "retarget" || landed, `${ref} 的前置没进主干就改了目标`);
        if (!this.perform(m, ref, task, taskPaused, action)) break;
      }
      if (task.claims.length && this.owner(task) !== m.id) {
        const left = m.sessions.find((s) => s.ref === ref && s.state === "running" && s.stopRequestedAt === undefined && local.sessions.some((x) => x.id === s.id && x.state === "running"));
        this.check(!left, `${m.id} 不再拥有 ${ref}，却没停会话 ${left?.id}`);
      }
      if (taskPaused && this.isTaskPaused(m, this.facts(this.truths.get(ref)!))) {
        const left = m.sessions.find((s) => s.ref === ref && s.state === "running" && s.stopRequestedAt === undefined && local.sessions.some((x) => x.id === s.id && x.state === "running"));
        this.check(!left, `${m.id} 已暂停 ${ref}，却没停会话 ${left?.id}`);
      }
    }
  }

  /** 归属在每个动作前重新核对一次；不归本机就只能停会话；执行启动/续接前也核对是否刚被暂停 */
  private perform(m: Machine, ref: string, read: Task, wasPaused: boolean, a: Action): boolean {
    const truth = this.truths.get(ref)!;
    const { task } = truth;
    const mine = this.owner(task) === m.id;
    if (!mine && a.type !== "stop" && a.type !== "note") {
      if (this.owner(read) !== m.id) this.check(false, `${m.id} 不拥有 ${ref}，却要执行 ${a.type}`);
      return false;
    }
    if ((a.type === "start" || a.type === "send" || a.type === "resume") && this.isTaskPaused(m, task)) {
      if (wasPaused) this.check(false, `${m.id} 已暂停 ${ref}，却要执行 ${a.type}`);
      return false;
    }
    this.note(`${m.id} ${ref} ${JSON.stringify(a)}`);
    const status = (labels: Labels, all: readonly Label[]) => all.filter((l) => labels[l] !== undefined).join();
    switch (a.type) {
      case "label": {
        const labels = a.target === "issue" ? task.issue!.labels : task.pr!.labels;
        const all = a.target === "issue" ? ISSUE_STATUS : PR_STATUS;
        const before = status(labels, all.filter((l) => l !== "auto:queued"));
        for (const l of a.remove) delete labels[l];
        for (const l of a.add) labels[l] = this.tickClock();
        const after = status(labels, all.filter((l) => l !== "auto:queued"));
        const free = read.pr?.state !== "open" || read.pr.labels["auto:pr"] === undefined;
        this.check(!truth.handedOver || before === after || free, `${ref} 已交给人，程序却改了状态标签`);
        break;
      }
      case "append": {
        const e = a.entry;
        if (e.type === "adopted") {
          const round = Math.max(0, ...read.claims.map((c) => c.round));
          const epoch = this.epochOf(read);
          const dev = this.lastAttemptOutcome(m, ref, `${ref}/${round}/dev/${epoch}`);
          if (dev !== undefined) {
            this.check(dev.kind === "finished", `${m.id} ${ref} 开发会话未输出 finished（${dev.kind}）却被 adopted 放行`);
            const ws = m.workspaces.get(ref);
            this.check(!ws || ws.clean, `${m.id} ${ref} 工作树未清理干净却被 adopted 放行`);
            const tidied = this.lastAttemptOutcome(m, ref, `${ref}/${round}/dev/${epoch}/tidy`);
            this.check(tidied === undefined || tidied.kind === "finished" || tidied.kind === "declined", `${m.id} ${ref} 开发 tidy 未结案却被 adopted 放行`);
          }
        }
        if (e.type === "rework-end") {
          const round = Math.max(0, ...read.claims.map((c) => c.round));
          const epoch = this.epochOf(read);
          const n = this.reworkIndexOf(read);
          const rw = this.lastAttemptOutcome(m, ref, `${ref}/${round}/rework/${epoch}/${n}`);
          if (rw !== undefined) {
            this.check(
              rw.kind === "finished" || rw.kind === "declined",
              `${m.id} ${ref} 返工会话未输出有效结果（${rw.kind}）却被 rework-end 放行`,
            );
            const ws = m.workspaces.get(ref);
            this.check(!ws || ws.clean, `${m.id} ${ref} 工作树未清理干净却被 rework-end 放行`);
            const tidied = this.lastAttemptOutcome(m, ref, `${ref}/${round}/rework/${epoch}/${n}/tidy`);
            this.check(tidied === undefined || tidied.kind === "finished" || tidied.kind === "declined", `${m.id} ${ref} 返工 tidy 未结案却被 rework-end 放行`);
          }
        }
        task.journal.push({ ...e, round: Math.max(...task.claims.map((c) => c.round)) });
        this.count(e.type === "stop" ? `stop:${e.reason}` : e.type === "rework" ? `rework:${e.cause}` : e.type);
        if (e.type === "rework-end" && e.result === "updated") {
          const last = task.journal.findLast((x) => x.type === "rework");
          this.check(
            last !== undefined && (last.cause === "review" || last.cause === "feedback"),
            `${ref} 非审核/评论返工却按无提交完成结束了`,
          );
          this.count("rework-updated");
        }
        if (e.type === "rework-end" && e.result === "resolved") {
          const last = task.journal.findLast((x) => x.type === "rework");
          const ok =
            last !== undefined &&
            ((last.cause === "ci" && task.pr?.ci === "passed") || (last.cause === "conflict" && task.pr?.mergeable === "clean"));
          this.check(ok, `${ref} CI 未通过或冲突仍在，却按问题已解决结束了`);
          this.count("rework-resolved");
        }
        if (e.type === "done") {
          const gate = truth.gated.get(e.head);
          this.check(!this.settings.requireCi || gate?.ci === true, `${ref} 的 CI 没过就算完成`);
          for (const r of this.settings.reviewers) this.check(gate?.passed.has(r.id) === true, `${ref} 没过 ${r.id} 的审核就算完成`);
        }
        if (e.type === "handed-over") {
          truth.handedOver = true;
          const issueDone = !task.issue || this.statusOf(task.issue.labels, ISSUE_STATUS).includes("auto:done");
          this.check(task.pr!.labels["auto:ready"] !== undefined && issueDone, `${ref} 交给人时标签没打好`);
        }
        if (e.type === "off") truth.handedOver = false;
        if (e.type === "continue") {
          truth.handedOver = false;
          this.recount(truth);
        }
        break;
      }
      case "note":
        task.notes[a.key] = a.value;
        break;
      case "verdict":
        this.publish(truth, a.verdict);
        break;
      case "retarget":
        task.pr!.stacked = false;
        this.count("retarget");
        break;
      case "prepare-base":
        m.workspaces.set(ref, { clean: true, base: truth.dependsOn.length > 1 && this.rand() < 0.3 ? "conflict" : "ready" });
        break;
      case "start":
        if (m.sessions.some((s) => s.ref === ref && s.turns.some((t) => t.key === a.key))) break;
        this.check(a.role !== "review" || !read.pr!.draft, `${ref} 还是草稿就开了审核`);
        this.launch(m, truth, read, a.role, a.key, true);
        m.sessions.push({
          id: `s${++this.ids}`, ref, machine: m.id, role: a.role, state: "running", driven: true,
          startedAt: this.now, lastActivityAt: this.now, turns: [{ key: a.key }],
          ...(a.reviewer !== undefined && { reviewer: a.reviewer }), ...(a.head !== undefined && { head: a.head }),
        });
        break;
      case "send": {
        const s = m.sessions.find((x) => x.id === a.session)!;
        if (s.turns.some((t) => t.key === a.key)) break;
        if (a.prompt === "verdict" || a.prompt === "result") {
          const baseKey = a.key.replace(/\/ask(?:\/\d+)?$/, "");
          const asked = s.turns.filter((t) => t.key === `${baseKey}/ask` || t.key.startsWith(`${baseKey}/ask/`)).length;
          this.check(asked < this.settings.asks, `${m.id} ${ref} ${baseKey} 追问超过上限 ${this.settings.asks}`);
        }
        this.launch(m, truth, read, s.role, a.key);
        s.turns.push({ key: a.key });
        this.resumeSession(s);
        break;
      }
      case "resume": {
        const s = m.sessions.find((x) => x.id === a.session)!;
        this.check(
          s.state === "quota" && s.quotaUntil !== undefined && this.now >= s.quotaUntil + QUOTA_RESUME_BUFFER,
          `${m.id} ${ref} 限额未到自动续跑时间就发了 resume`,
        );
        this.resumeSession(s);
        this.count("quota-resume");
        break;
      }
      case "stop": {
        const s = m.sessions.find((x) => x.id === a.session)!;
        if (s.state === "ended") break;
        s.stopRequestedAt = this.now;
        // 有时停不掉
        if (this.rand() < 0.95) this.endSession(s, a.reason === "paused" ? { kind: "paused" } : undefined);
        break;
      }
      case "discard-reviews": {
        const ws = m.workspaces.get(ref)!;
        ws.clean = true;
        for (const id of a.sessions) this.endSession(m.sessions.find((x) => x.id === id)!, { kind: "crashed" });
        this.count("discard");
        break;
      }
      case "archive":
        this.check(m.workspaces.get(ref)!.clean, `${ref} 有没推送的代码却被归档`);
        m.workspaces.delete(ref);
        this.count("archive");
        break;
    }
    return true;
  }

  private publish(truth: Truth, v: Verdict): void {
    truth.task.pr!.verdicts.push(v);
    truth.failedFixes.clear();
    const gate = this.gate(truth, v.head);
    if (v.pass) gate.passed.add(v.reviewer);
    else gate.passed.delete(v.reviewer);
  }

  private recount(truth: Truth): void {
    truth.reworks.clear();
    truth.rejections.clear();
    truth.failedFixes.clear();
  }

  private gate(truth: Truth, head: string) {
    let gate = truth.gated.get(head);
    if (!gate) truth.gated.set(head, (gate = { ci: false, passed: new Set() }));
    return gate;
  }

  /** 会话要动起来之前，查“只有一个会话改代码”等规则 */
  private launch(m: Machine, truth: Truth, read: Task, role: Session["role"], key: string, fresh = false): void {
    const { ref } = truth.task;
    const busy = m.sessions.filter((s) => s.ref === ref && s.state === "running" && s.driven);
    this.check(!busy.some((s) => s.role === "writer"), `${m.id} ${ref} 已有会话在改代码，又启动 ${key}`);
    if (role === "writer") this.check(busy.length === 0, `${m.id} ${ref} 审核期间启动了改代码的会话 ${key}`);
    this.check(!truth.handedOver, `${ref} 已交给人，又启动了 ${key}`);
    if (read.pr?.state === "open") {
      this.check(read.pr.labels["auto:pr"] !== undefined || key.includes("/dev/"), `${ref} 的 PR 没有 auto:pr，却启动了 ${key}`);
    }
    if (read.issue) this.check(read.issue.open || read.pr?.state === "open", `${ref} 已关闭，却启动了 ${key}`);
    this.check(this.occupied(m) <= (this.limits.total ?? Infinity), `${m.id} 超过名额`);
    const rework = /\/rework\/\d+\/\d+/.exec(key)?.[0];
    if (rework && !key.includes("tidy")) {
      truth.reworks.add(rework);
      const { cause, feedback, head } = truth.task.journal.findLast((e) => e.type === "rework")!;
      // 带着新评论去修，或这个提交进过审核，都重新数
      const fixedBefore = feedback.length > 0 || truth.task.pr!.verdicts.some((v) => v.head === head);
      if (fixedBefore || cause === "review" || cause === "feedback") truth.failedFixes.clear();
      if (cause === "review") truth.rejections.add(rework);
      if (cause === "ci" || cause === "conflict") truth.failedFixes.add(rework);
      this.check(truth.rejections.size <= this.settings.rework.rows.length, `${ref} 返工超过上限`);
      this.check(truth.failedFixes.size <= this.settings.fixAttempts, `${ref} CI 和冲突连续没修好却不停`);
      const known = m.sessions.some((s) => s.ref === ref && s.role === "writer");
      this.check(cause === "review" || !fresh || !known || !key.endsWith("/0"), `${ref} 不是审核不过却换了会话 ${key}`);
      const recorded = truth.task.journal.slice(truth.task.journal.findLastIndex((e) => e.type === "continue") + 1);
      const from = recorded.filter((e) => e.type === "rework").length;
      this.check(truth.reworks.size <= from, `${ref} 有返工没记录`);
    }
  }

  private isTaskPaused(m: Machine, task: Task): boolean {
    if (this.owner(task) !== m.id || this.closedSinceClaim(task)) return false;
    const round = Math.max(0, ...task.claims.map((c) => c.round));
    if (round === 0 || m.paused.get(task.ref) !== round) return false;
    const last = task.journal.at(-1)?.type;
    if (last === "done" || last === "handed-over" || last === "off" || last === "stop") return false;
    if (task.pr && task.pr.labels["auto:pr"] === undefined && task.journal.some((e) => e.type === "adopted")) return false;
    return true;
  }

  /** 这台机器手上还没交出去的单：只看平台上看得见的结果 */
  private occupied(m: Machine): number {
    let n = 0;
    for (const { task, handedOver } of this.truths.values()) {
      if (this.owner(task) !== m.id || handedOver) continue;
      const last = task.journal.at(-1)?.type;
      if (!this.closedSinceClaim(task) && last !== "off") n++;
    }
    return n;
  }

  /** 独立从只读任务快照计算当前 epoch（本轮 fresh 认领之后的 continue 次数） */
  private epochOf(task: Task): number {
    const start = task.claims.filter((c) => c.fresh).reduce((max, c) => Math.max(max, c.round), 0);
    return task.journal.filter((e) => e.round >= start && e.type === "continue").length;
  }

  /** 独立计算当前 epoch 内的返工序号（1-based） */
  private reworkIndexOf(task: Task): number {
    const start = task.claims.filter((c) => c.fresh).reduce((max, c) => Math.max(max, c.round), 0);
    const active = task.journal.filter((e) => e.round >= start);
    const lastContinue = active.findLastIndex((e) => e.type === "continue");
    return active.slice(lastContinue + 1).filter((e) => e.type === "rework").length;
  }

  /** 独立查询本机在指定任务步骤上的最后一次尝试结果 */
  private lastAttemptOutcome(m: Machine, ref: string, base: string): Outcome | undefined {
    let last: Outcome | undefined;
    for (let n = 0; ; n++) {
      const key = `${base}/${n}`;
      const session = m.sessions.find((s) => s.ref === ref && s.turns.some((t) => t.key === key));
      if (!session) return last;
      const asked = session.turns.filter((t) => t.key === `${key}/ask` || t.key.startsWith(`${key}/ask/`));
      const turn = asked.at(-1) ?? session.turns.find((t) => t.key === key)!;
      last = turn.outcome ?? { kind: "crashed" };
    }
  }

  /** 认领或继续之后又关过，不管有没有重开 */
  private closedSinceClaim(task: Task): boolean {
    const continued = task.journal.findLast((e) => e.type === "continue");
    const since = Math.max(0, ...task.claims.map((c) => c.since), continued?.labelAt ?? 0);
    return Math.max(task.pr?.lastClosedAt ?? 0, task.issue?.lastClosedAt ?? 0) > since;
  }

  // ---- 会话 ----

  private resumeSession(s: SimSession): void {
    s.state = "running";
    s.driven = true;
    s.lastActivityAt = this.now;
    delete s.stopRequestedAt;
    delete s.quotaUntil;
  }

  private endSession(s: SimSession, outcome?: Outcome): void {
    s.state = "ended";
    s.driven = false;
    s.lastActivityAt = this.now;
    const turn = s.turns.at(-1);
    if (outcome && turn) turn.outcome = outcome;
  }

  finish(m: Machine, s: SimSession, honest: boolean): void {
    const truth = this.truths.get(s.ref)!;
    const { task } = truth;
    const r = honest ? 0.99 : this.rand();
    const key = s.turns.at(-1)?.key ?? "";
    this.note(`${m.id} ${s.ref} 会话 ${s.id} 结束 ${key} (${r.toFixed(2)})`);
    if (r < 0.06) {
      s.state = "quota";
      s.driven = false;
      s.quotaUntil = this.now + 90 * MINUTE;
      this.count("quota");
      return;
    }
    const ws = m.workspaces.get(s.ref);
    const produce = () => {
      if (task.pr?.state === "open") this.push(truth);
      else if (task.issue?.open && key.includes("/dev/") && !key.includes("/tidy/")) {
        task.pr = this.newPr(++this.ids, truth.dependsOn.length > 0);
      }
    };

    if (r < 0.12) {
      // 模拟半成品推送或建 PR 后崩溃，检验状态机绝不跳过 finished 校验
      if (s.role === "writer" && !key.includes("/base/") && !key.includes("/tidy/") && m.online && this.rand() < 0.5) produce();
      return this.endSession(s, { kind: "crashed" });
    }

    if (s.role === "review") {
      if (r < 0.2) return this.endSession(s, { kind: "malformed" });
      if (r < 0.24 && ws) ws.clean = false;
      return this.endSession(s, { kind: "verdict", head: s.head!, pass: honest || this.rand() < 0.6 });
    }
    if (key.includes("/base/") && !key.includes("/tidy/")) {
      if (ws && r > 0.3) ws.base = "ready";
      if (!honest && ws && r < 0.2) ws.clean = false;
      if (!honest && r < 0.17) return this.endSession(s, { kind: "malformed" });
      if (!honest && r < 0.22) return this.endSession(s, { kind: "question" });
      if (honest && ws) ws.clean = true;
      return this.endSession(s, { kind: "finished" });
    }
    if (r < 0.17) {
      // 模拟已建 PR / 已推新提交但未输出 finished（如后台测试未结束或漏写 JSON）
      if (!key.includes("/tidy/") && m.online && this.rand() < 0.6) produce();
      if (key.includes("/tidy/") && ws && this.rand() < 0.5) ws.clean = true;
      return this.endSession(s, { kind: "malformed" });
    }
    if (r < 0.22) return this.endSession(s, { kind: "question" });
    if (r < 0.3) return this.endSession(s, { kind: "declined" });
    if (r < 0.36) return this.endSession(s, { kind: "finished" });
    if (r < 0.42 || !m.online) {
      if (ws) ws.clean = false;
      return this.endSession(s, { kind: "finished" });
    }
    if (ws) ws.clean = true;
    if (!key.includes("/tidy/")) produce();
    this.endSession(s, { kind: "finished" });
  }

  private push(truth: Truth): void {
    const pr = truth.task.pr!;
    pr.head = `h${++this.ids}`;
    pr.headAt = this.tickClock();
    pr.ci = "pending";
    pr.mergeable = "clean";
  }

  private setCi(truth: Truth, passed: boolean): void {
    truth.task.pr!.ci = passed ? "passed" : "failed";
    // 只要这个提交通过过就算；之后又变红，程序有可能已经读到通过
    if (passed) this.gate(truth, truth.task.pr!.head).ci = true;
  }

  // ---- 随机事件 ----

  private pick<T>(items: readonly T[]): T | undefined {
    return items[Math.floor(this.rand() * items.length)];
  }

  step(): void {
    this.now += Math.floor(this.rand() * 20_000);
    const r = this.rand();
    if (r < 0.62) return this.advance(this.pick(this.machines)!);
    if (r < 0.8) {
      const m = this.pick(this.machines)!;
      const s = this.pick(m.sessions.filter((x) => x.state === "running"));
      if (s && m.up) this.finish(m, s, false);
      return;
    }
    if (r < 0.88) {
      const truth = this.pick([...this.truths.values()].filter((t) => t.task.pr?.state === "open"));
      if (truth) this.setCi(truth, this.rand() < 0.8);
      return;
    }
    if (r < 0.91) {
      this.now += this.pick([5, 40, 70, 100])! * MINUTE;
      return;
    }
    if (r < 0.94) return this.trouble(this.pick(this.machines)!);
    this.human();
  }

  /** 走一小步：读事实，或执行一个动作 */
  advance(m: Machine): void {
    if (!m.up || !m.online) return;
    m.tick ??= this.tick(m);
    if (m.tick.next().done) delete m.tick;
  }

  private trouble(m: Machine): void {
    const r = this.rand();
    if (!m.up) {
      m.up = true;
      return;
    }
    delete m.tick;
    if (r < 0.35) {
      this.note(`${m.id} 崩溃`);
      this.count("crash");
      m.up = false;
      for (const s of m.sessions) if (s.state === "running") this.endSession(s, { kind: "crashed" });
    } else if (r < 0.75) {
      m.online = !m.online;
      this.note(`${m.id} ${m.online ? "联网" : "断网"}`);
      if (!m.online) this.count("offline");
    } else {
      this.note(`${m.id} 丢失本地数据库`);
      this.count("db-loss");
      // 会话还在 Paseo 里，只是认不出是为哪件活开的
      for (const s of m.sessions) {
        s.turns = [];
        s.role = "writer";
      }
    }
  }

  private human(): void {
    const truth = this.pick([...this.truths.values()])!;
    const { task } = truth;
    const { issue } = task;
    const pr = task.pr?.state === "open" ? task.pr : undefined;
    const r = this.rand();
    this.note(`人 ${task.ref} ${r.toFixed(3)}`);
    if (r < 0.2) this.instruct(truth);
    else if (r < 0.3 && pr) {
      pr.feedback.push(`c${++this.ids}`);
      truth.failedFixes.clear();
    } else if (r < 0.32 && pr) {
      pr.draft = !pr.draft;
      this.count("draft");
    } else if (r < 0.38 && pr) this.push(truth);
    else if (r < 0.46 && pr) pr.mergeable = "conflict";
    else if (r < 0.54) (issue ?? pr ?? { labels: {} as Labels }).labels["auto:release"] = this.tickClock();
    else if (r < 0.58 && pr) {
      delete pr.labels["auto:pr"];
      this.count("human-off");
    } else if (r < 0.64 && pr) pr.labels["auto:pr"] ??= this.tickClock();
    else if (r < 0.74 && pr && pr.labels["auto:ready"] !== undefined && !pr.stacked) this.closePr(truth, "merged");
    else if (r < 0.77 && pr) this.closePr(truth, "closed");
    else if (r < 0.79 && issue) this.closeIssue(truth);
    else if (r < 0.87) this.meddle(truth);
    else if (r < 0.92) {
      const s = this.pick(this.machines.flatMap((m) => m.sessions).filter((x) => x.ref === task.ref && x.role === "writer" && x.state === "ended"));
      if (s) {
        s.humanAt = s.lastActivityAt = this.now;
        this.count("human-session");
      }
    } else if (r < 0.95) {
      const owner = this.owner(task);
      const m = owner ? this.machines.find((x) => x.id === owner) : undefined;
      if (m && !this.closedSinceClaim(task)) {
        const round = Math.max(0, ...task.claims.map((c) => c.round));
        if (m.paused.get(task.ref) === round) {
          m.paused.delete(task.ref);
          this.count("task-resume");
        } else if (round > 0) {
          m.paused.set(task.ref, round);
          this.count("task-pause");
        }
      }
    } else if (r < 0.975) {
      const m = this.pick(this.machines)!;
      m.draining = !m.draining;
      this.note(`${m.id} ${m.draining ? "开启不接新单" : "恢复接新单"}`);
      this.count(m.draining ? "drain-on" : "drain-off");
    } else if (issue && !issue.open) {
      issue.open = true;
      truth.voidDone = false;
      issue.labels["auto:queued"] = this.tickClock();
      this.count("redo");
    }
  }

  /** 按 README 的说法打“继续”标签 */
  instruct({ task, handedOver }: Truth): void {
    const at = this.tickClock();
    const closed = task.issue?.open === false && !handedOver;
    if (!closed && task.pr?.state === "open") {
      task.pr.labels["auto:pr"] ??= at;
      task.pr.labels["auto:resume"] = this.tickClock();
    } else if (task.issue) {
      task.issue.open = true;
      task.issue.labels["auto:queued"] = at;
    }
  }

  /** 乱改程序的标签 */
  private meddle({ task }: Truth): void {
    const target = this.rand() < 0.5 ? task.issue : task.pr;
    if (!target) return;
    const l = this.pick<Label>(target === task.issue
      ? ["auto:in-progress", "auto:blocked", "auto:failed", "auto:queued"]
      : ["auto:reviewing", "auto:fixing", "auto:stopped"])!;
    if (target.labels[l] === undefined) target.labels[l] = this.tickClock();
    else delete target.labels[l];
  }

  closePr({ task }: Truth, state: "merged" | "closed"): void {
    task.pr!.state = state;
    task.pr!.lastClosedAt = this.tickClock();
    this.count(`pr-${state}`);
    if (state === "merged" && task.issue?.open) {
      task.issue.open = false;
      task.issue.lastClosedAt = this.tickClock();
    }
  }

  closeIssue(truth: Truth): void {
    const issue = truth.task.issue!;
    if (!issue.open) return;
    issue.open = false;
    issue.lastClosedAt = this.tickClock();
    truth.voidDone = true;
    this.count("issue-closed");
  }

  // ---- 收场 ----

  /** 外部条件都满足、人不再捣乱时，跑到没有事可做 */
  settle(rounds = 400): void {
    for (const m of this.machines) {
      m.up = m.online = true;
      m.draining = false;
      m.paused.clear();
      delete m.tick;
    }
    let quiet = 0;
    for (let i = 0; i < rounds; i++) {
      // 安静下来后，还有人停手 30 分钟、额度 90 分钟这两种等待要到期，跳快一点
      this.now += (quiet ? 31 : 2) * MINUTE;
      const before = this.log.length;
      for (const truth of this.truths.values()) {
        if (truth.task.pr?.state === "open" && truth.task.pr.ci !== "passed") this.setCi(truth, true);
        if (truth.task.pr) truth.task.pr.draft = false;
      }
      for (const m of this.machines) {
        for (const s of m.sessions) {
          if (s.state === "running") this.finish(m, s, true);
        }
        for (const _ of this.tick(m));
      }
      quiet = this.log.length === before ? quiet + 1 : 0;
      if (quiet > 5) return;
    }
    this.check(false, "一直停不下来");
  }

  /** 停下来之后，每张单都要有个说得清的去处 */
  checkSettled(): void {
    const held = new Map<string, number>();
    for (const m of this.machines) held.set(m.id, this.occupied(m));
    const full = this.machines.every((m) => held.get(m.id)! >= (this.limits.total ?? Infinity));
    for (const m of this.machines) this.check(held.get(m.id)! <= (this.limits.total ?? Infinity), `${m.id} 超过名额`);
    for (const truth of this.truths.values()) {
      const { task, dependsOn } = truth;
      const issue = this.statusOf(task.issue?.labels, ISSUE_STATUS);
      const pr = this.statusOf(task.pr?.labels, PR_STATUS);
      const where = `${task.ref} Issue[${issue}] PR[${task.pr?.state} ${pr}]`;
      if (truth.handedOver && task.pr?.state === "open") continue;
      if (task.issue && !task.issue.open) continue;
      if (issue.includes("auto:queued") && (task.claims.length === 0 || this.closedSinceClaim(task))) {
        const waiting = dependsOn.some((n) => {
          const d = this.dependency(n);
          return d.notPlanned || d.pr !== "merged" && !(d.doneLabel && d.pr === "open");
        });
        this.check(full || waiting, `${where} 能做却没人做`);
        continue;
      }
      if (task.claims.length > 0) this.check(issue.length <= 1 && (pr.length <= 1 || task.pr!.state !== "open"), `${where} 状态标签不止一个`);
      if (task.pr && task.pr.state !== "open") {
        this.check(!["auto:in-progress", "auto:blocked", "auto:failed"].includes(issue[0] ?? "") || task.claims.length === 0 || !this.closedSinceClaim(task), `${where} 已结束却还有进行中的标签`);
        continue;
      }
      const pair = `${issue[0] ?? "-"} ${pr[0] ?? "-"}`;
      const parked = task.claims.length === 0 || task.journal.at(-1)?.type === "off" || this.closedSinceClaim(task);
      // 没人认领的单归人管，上面的标签程序不动
      if (task.claims.length === 0 && (task.issue ? !issue.includes("auto:queued") : task.pr?.labels["auto:pr"] === undefined)) continue;
      const releasing = !parked && (task.issue ?? task.pr)!.labels["auto:release"] !== undefined;
      if (releasing) {
        const elsewhere = this.machines.filter((m) => m.id !== this.owner(task));
        this.check(elsewhere.every((m) => held.get(m.id)! >= (this.limits.total ?? Infinity)), `${where} 有机器空着却没人接手`);
        continue;
      }
      const stopped = ["auto:blocked auto:stopped", "auto:failed auto:stopped", "auto:blocked -", "auto:failed -", "- auto:stopped"];
      this.check(stopped.includes(pair) || (parked && (pair === "- -")) || (task.claims.length === 0 && full), `${where} 无声停住`);
    }
  }

  private statusOf(labels: Labels | undefined, all: readonly Label[]): Label[] {
    return all.filter((l) => labels?.[l] !== undefined);
  }
}

export function explore(o: Options & { steps: number }): World {
  const w = new World(o);
  const autoAt = w.now;
  w.addIssue(1, [], true, [{ decision: "queue", severity: "p1", triggerAt: autoAt - 10, at: autoAt, autoQueued: true, machine: "m0" }]);
  w.addIssue(2);
  w.addIssue(3, [1]);
  w.addIssue(4, [1, 2]);
  const p0At = w.now;
  w.addIssue(5, [], true, [{ decision: "queue", severity: "p0", triggerAt: p0At - 10, at: p0At, autoQueued: true, machine: "m0" }]);
  w.addPr(50);
  w.addPr(51, false);
  for (let i = 0; i < o.steps; i++) w.step();
  w.settle();
  w.checkSettled();
  // 人把停下的都处理掉，剩下的应该能全部做完
  for (let i = 0; i < 12; i++) {
    for (const truth of w.truths.values()) {
      const { issue, pr } = truth.task;
      if (issue) delete issue.labels["auto:release"];
      if (pr?.state === "open") {
        delete pr.labels["auto:release"];
        pr.mergeable = "clean";
        if ((truth.task.ref !== "pr:51" || truth.task.claims.length) && !truth.handedOver) w.instruct(truth);
        else if (truth.handedOver && !pr.stacked) w.closePr(truth, "merged");
      } else if (pr?.state !== "merged" && issue) w.instruct(truth);
    }
    w.settle();
  }
  for (const [ref, { task }] of w.truths) {
    if (ref !== "pr:51" && (task.issue || task.pr?.state === "open")) w.check(task.pr?.state === "merged", `${ref} 最后没有做完`);
  }
  const outsider = w.truths.get("pr:51")!.task;
  if (outsider.pr!.labels["auto:pr"] === undefined && !outsider.claims.length) {
    w.check(outsider.journal.length === 0 && outsider.pr!.verdicts.length === 0, "没有 auto:pr 的 PR 被动过");
  }
  return w;
}
