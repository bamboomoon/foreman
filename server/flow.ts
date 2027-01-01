import { progressOf, type Progress, type Rework } from "./journal.ts";
import {
  BLOCKED_REASONS,
  ISSUE_STATUS,
  PR_STATUS,
  QUOTA_RESUME_BUFFER,
  type Action,
  type Agent,
  type FlowSettings,
  type JournalEntry,
  type Label,
  type Labels,
  type Local,
  type Outcome,
  type Prompt,
  type PullRequest,
  type ReworkCause,
  type Session,
  type StopReason,
  type Task,
  type Time,
} from "./model.ts";
import { currentClaim, currentPr, dependencyState, endedAt, isDone, releaseRequestedAt } from "./ownership.ts";

export type Stage =
  | "unclaimed"
  | "developing"
  | "checking"
  | "fixing"
  | "blocked"
  | "failed"
  | "done"
  /** 人去掉了 auto:pr */
  | "off"
  | "ended";

export interface Context {
  machine: string;
  now: Time;
  settings: FlowSettings;
  /** 已完成或停手的单要继续时，拿到了名额 */
  granted: boolean;
  /** 暂停时不启动、不续接会话 */
  paused: boolean;
  /** 单子被单独暂停：立即停掉在跑的会话并停止推进 */
  taskPaused?: boolean;
  /** 账号额度恢复的时间 */
  quota: Record<string, Time | undefined>;
}

export const HUMAN_QUIET: Time = 30 * 60_000;
const STOP_GRACE: Time = 5 * 60_000;

/** 只看平台上的事实，所以每台机器算出来都一样 */
export function stageOf(task: Task, p: Progress = progressOf(task)): Stage {
  if (!currentClaim(task)) return "unclaimed";
  if (endedAt(task, p) !== undefined) return "ended";
  const pr = currentPr(task);
  if (p.off || (p.adopted && pr && pr.labels["auto:pr"] === undefined)) return "off";
  if (isDone(task, p)) return "done";
  if (p.stop) return isBlocked(p.stop) ? "blocked" : "failed";
  if (!p.adopted) return "developing";
  const last = p.reworks.at(-1);
  return last && !last.result ? "fixing" : "checking";
}

/** 停手和完成都要等写进进度记录才让出名额，否则标签改回来、又推了提交，单子会复活而超额 */
export function holdsSlot(task: Task): boolean {
  const p = progressOf(task);
  const stage = stageOf(task, p);
  if (stage === "off") return !p.off;
  if (stage === "done") return !p.handedOver;
  return stage !== "unclaimed" && stage !== "ended";
}

/** 已完成或停手的单，人打了 auto:resume 的时间 */
export function waitingToContinueSince(task: Task): Time | undefined {
  const p = progressOf(task);
  const stage = stageOf(task, p);
  if ((stage !== "done" && stage !== "off") || releaseRequestedAt(task) !== undefined) return undefined;
  return continueLabel(task, p);
}

function isBlocked(reason: StopReason): boolean {
  return (BLOCKED_REASONS as readonly string[]).includes(reason);
}

/** 还没用掉的“继续”标签 */
export function continueLabel(task: Task, p: Progress): Time | undefined {
  const pr = currentPr(task);
  const at = pr ? pr.labels["auto:resume"] : task.issue?.labels["auto:queued"];
  if (at === undefined || at === p.continuedLabelAt) return undefined;
  if (pr) return p.adopted && pr.labels["auto:pr"] === undefined ? undefined : at;
  return at > currentClaim(task)!.since ? at : undefined;
}

/** 一张单的下一步。每次只走一步，执行完重新读取事实再算。 */
export function decide(task: Task, local: Local, ctx: Context): Action[] {
  const claim = currentClaim(task);
  if (!claim) return unwritten(task, explainWaiting(task));
  // 不归本机：停掉会话，别的都不碰
  if (claim.machine !== ctx.machine) return stopAll(local, ctx);
  return new Decision(task, local, ctx).run();
}

/** 排着的单为什么开不了工 */
function explainWaiting({ issue, pr }: Task): Action[] {
  if (!issue?.open || issue.labels["auto:queued"] === undefined || pr?.state === "open") return [];
  if (issue.dependencies === "unreadable") return [{ type: "note", target: "issue", key: "waiting", value: "unreadable" }];
  const voided = issue.dependencies.filter((d) => dependencyState(d) === "void").map((d) => d.number);
  return voided.length ? [{ type: "note", target: "issue", key: "waiting", value: `void:${voided.join(",")}` }] : [];
}

/** 去掉已经写过的提示 */
function unwritten({ notes }: Task, actions: Action[]): Action[] {
  return actions.filter((a) => a.type !== "note" || notes[a.key] !== a.value);
}

function stopAll(local: Local, ctx: Context, reason?: "paused"): Action[] {
  return local.sessions
    .filter((s) => s.state === "running" || s.state === "quota")
    .filter((s) => s.stopRequestedAt === undefined || ctx.now - s.stopRequestedAt > STOP_GRACE)
    .map((s) => ({ type: "stop", session: s.id, ...(reason !== undefined && { reason }) }));
}

type Turned = Outcome | Action[];

class Decision {
  private readonly task: Task;
  private readonly local: Local;
  private readonly ctx: Context;
  private readonly p: Progress;
  private readonly stage: Stage;
  private readonly pr: PullRequest | undefined;
  private readonly sessions: Session[];
  private readonly round: number;
  private quotaHeld = false;

  constructor(task: Task, local: Local, ctx: Context) {
    this.task = task;
    this.local = local;
    this.ctx = ctx;
    this.p = progressOf(task);
    this.stage = stageOf(task, this.p);
    this.pr = currentPr(task);
    this.sessions = local.sessions;
    this.round = currentClaim(task)!.round;
  }

  run(): Action[] {
    return unwritten(this.task, this.actions());
  }

  private actions(): Action[] {
    if (this.stage === "ended") return this.end();
    const parked = this.stage === "done" || this.stage === "off";
    // 要转走的单先停下，等别的机器接手
    if (!parked && releaseRequestedAt(this.task) !== undefined) {
      return [...stopAll(this.local, this.ctx), ...this.labels()];
    }
    if (this.stage === "off") return this.off();
    if (this.ctx.taskPaused && (this.stage === "developing" || this.stage === "checking" || this.stage === "fixing")) {
      return [...this.commands(), ...this.labels(), ...this.mergeOrder(), ...stopAll(this.local, this.ctx, "paused")];
    }
    const step = this.restrain(this.stage === "done" ? this.done() : this.step());
    return [...this.commands(), ...this.labels(), ...this.mergeOrder(), ...step];
  }

  private step(): Action[] {
    switch (this.stage) {
      case "blocked":
      case "failed": {
        const labelAt = continueLabel(this.task, this.p);
        return labelAt === undefined ? [] : [append({ type: "continue", labelAt })];
      }
      default:
        return this.work();
    }
  }

  // ---- 干活 ----

  private work(): Action[] {
    if (this.sessions.some((s) => s.state === "unknown")) return [];
    const voided = this.newlyVoid();
    if (voided.length) {
      const stops = stopAll(this.local, this.ctx);
      if (this.sessions.some((s) => s.state === "running" || s.state === "quota")) return stops;
      return [append({ type: "stop", reason: "dependency_void", voided })];
    }
    // 额度用完的会话：如果属于配置了可用备用模型的审核者，先停掉主会话以便立即切到备用模型；否则打标签并等恢复时间 + 缓冲到达后自动发“继续”
    const quota = this.sessions.filter((s) => s.state === "quota" && s.turns.length > 0);
    if (quota.length) {
      const switchable = this.stage === "checking" && this.pr
        ? quota.filter((s) => this.canFallbackQuota(s, this.pr!))
        : [];
      if (switchable.length) {
        return switchable
          .filter((s) => s.stopRequestedAt === undefined || this.ctx.now - s.stopRequestedAt > STOP_GRACE)
          .map((s): Action => ({ type: "stop", session: s.id }));
      }
      this.quotaHeld = true;
      return quota
        .filter((s) => s.quotaUntil !== undefined && this.ctx.now >= s.quotaUntil + QUOTA_RESUME_BUFFER)
        .map((s): Action => ({ type: "resume", session: s.id }));
    }
    const running = this.sessions.filter((s) => s.state === "running");
    if (running.length) return this.watch(running);
    switch (this.stage) {
      case "developing":
        return this.develop();
      case "fixing":
        return this.fix(this.p.reworks.at(-1)!);
      default:
        return this.check(this.pr!);
    }
  }

  private newlyVoid(): number[] {
    const deps = this.task.issue?.dependencies;
    if (!deps || deps === "unreadable" || (this.pr && !this.pr.stacked)) return [];
    return deps
      .filter((d) => dependencyState(d) === "void" && !this.p.acknowledgedVoid.has(d.number))
      .map((d) => d.number);
  }

  private watch(running: Session[]): Action[] {
    const { now, settings } = this.ctx;
    const actions: Action[] = [];
    for (const s of running) {
      const stale = s.role === "review" && this.pr !== undefined && s.head !== undefined && s.head !== this.pr.head;
      const stuck = now - s.lastActivityAt > timeoutOf(s, settings.timeouts);
      if (!stale && !stuck) continue;
      if (s.stopRequestedAt === undefined) actions.push({ type: "stop", session: s.id });
      else if (now - s.stopRequestedAt > STOP_GRACE) return [append({ type: "stop", reason: "session_stuck" })];
    }
    return actions;
  }

  private develop(): Action[] {
    const { task, pr, p } = this;
    const devBase = `dev/${p.epoch}`;
    const devTried = this.attempts(devBase);
    // 无 Issue 的 PR，或转交/接手时已有 PR（本机当前轮次未启动过开发会话）直接接管
    if (pr && (!task.issue || devTried.length === 0)) {
      if (pr.labels["auto:pr"] === undefined) return [{ type: "label", target: "pr", add: ["auto:pr"], remove: [] }];
      return [append({ type: "adopted" })];
    }
    if (task.issue) {
      const baseKey = `base/${p.epoch}`;
      const baseTried = this.attempts(baseKey);
      const needBase = this.local.workspace?.base !== "ready";
      if (needBase && this.local.workspace?.base !== "conflict") return [{ type: "prepare-base" }];
      if (needBase || (baseTried.length > 0 && devTried.length === 0)) {
        const merged = this.writer(baseKey, "base", this.ctx.settings.dev, false);
        if (Array.isArray(merged)) return merged;
        if (merged.kind !== "finished") return [append({ type: "stop", reason: "dependency_conflict" })];
        const dirty = this.settleClean(baseKey);
        if (dirty) return dirty;
        if (needBase) return [append({ type: "stop", reason: "dependency_conflict" })];
      }
    }
    const result = this.writer(devBase, "dev", this.ctx.settings.dev, true);
    if (Array.isArray(result)) return result;
    if (result.kind === "finished") {
      const dirty = this.settleClean(devBase);
      if (dirty) return dirty;
      if (!pr) return [append({ type: "stop", reason: "no_result" })];
      if (pr.labels["auto:pr"] === undefined) return [{ type: "label", target: "pr", add: ["auto:pr"], remove: [] }];
      return [append({ type: "adopted" })];
    }
    return [append({ type: "stop", reason: "needs_answer" })];
  }

  private fix(rework: Rework): Action[] {
    const key = `rework/${this.p.epoch}/${this.p.reworks.length}`;
    const pushed = this.pr!.head !== rework.head;
    const tried = this.attempts(key);
    // 转交接手或外部已推送新提交（本机本次返工未启动过会话）时直接结束返工
    if (pushed && tried.length === 0) return [append({ type: "rework-end", result: "pushed" })];

    // 只有审核不过才按表换人，其余都回最近改代码的会话
    const rows = this.ctx.settings.rework.rows;
    const row = rework.cause === "review" ? rows[Math.min(this.rejections(), rows.length) - 1] : undefined;
    const agent = row?.session === "new" && row.agent !== "dev" ? row.agent : this.ctx.settings.dev;
    const result = this.writer(key, "rework", agent, row?.session !== "new");
    if (Array.isArray(result)) return result;
    if (result.kind === "question") return [append({ type: "stop", reason: "needs_answer" })];

    const dirty = this.settleClean(key);
    if (dirty) return dirty;
    if (pushed) return [append({ type: "rework-end", result: "pushed" })];
    if (result.kind === "declined") return [append({ type: "rework-end", result: "declined" })];
    if (rework.cause === "review" || rework.cause === "feedback") return [append({ type: "rework-end", result: "updated" })];
    const resolved =
      (rework.cause === "ci" && this.pr!.ci === "passed") ||
      (rework.cause === "conflict" && this.pr!.mergeable === "clean");
    return [append(resolved ? { type: "rework-end", result: "resolved" } : { type: "stop", reason: "no_result" })];
  }

  private check(pr: PullRequest): Action[] {
    const { settings, now } = this.ctx;
    const tidying = this.settleTidy(`tidy/${this.p.epoch}/${pr.head}`, false);
    if (tidying) return tidying;
    const collected = this.collectReviews(pr);
    if (collected) return collected;

    if (pr.draft) return [{ type: "note", target: "pr", key: "draft", value: String(this.round) }];
    if (pr.mergeable === "unknown") return [];
    if (pr.mergeable === "conflict") return this.rework("conflict", pr);
    if (settings.requireCi) {
      if (pr.ci === "none") return now - pr.headAt > settings.ciGrace ? [append({ type: "stop", reason: "ci_missing" })] : [];
      if (pr.ci === "pending") return [];
      if (pr.ci === "failed") return this.rework("ci", pr);
    }
    if (settings.rework.enabled && this.newFeedback(pr).length) return this.rework("feedback", pr);

    const missing = settings.reviewers.filter((r) => this.verdictOf(r.id, pr) === undefined);
    if (missing.length) return this.review(missing, pr);
    if (settings.reviewers.some((r) => this.verdictOf(r.id, pr) === false)) return this.rework("review", pr);
    return [append({ type: "done", head: pr.head })];
  }

  // ---- 审核 ----

  /** 原来没过的审核者要对同一个提交复审：返工说明了无需修改、仅更新了 PR 说明，或者不返工而人要求继续 */
  private recheckOf(pr: PullRequest): { mode: "declined" | "updated"; token: number | string; keyPart: string } | undefined {
    if (!this.ctx.settings.rework.enabled && this.p.epoch > 0) {
      return { mode: "declined", token: this.p.epoch, keyPart: "recheck" };
    }
    for (let i = this.p.reworks.length - 1; i >= 0; i--) {
      const r = this.p.reworks[i]!;
      if (r.cause !== "review" || r.head !== pr.head) continue;
      if (r.result === "declined") return { mode: "declined", token: this.p.epoch, keyPart: "recheck" };
      if (r.result === "updated") {
        const n = i + 1;
        return { mode: "updated", token: `${this.p.epoch}:${n}`, keyPart: `recheck-${n}` };
      }
    }
    return undefined;
  }

  private verdictOf(reviewer: string, pr: PullRequest): boolean | undefined {
    const last = pr.verdicts.findLast((v) => v.reviewer === reviewer && v.head === pr.head);
    const recheck = this.recheckOf(pr);
    if (last && !last.pass && recheck && last.recheck !== recheck.token) return undefined;
    return last?.pass;
  }

  private reviewKey(reviewer: string, pr: PullRequest): string {
    const recheck = this.recheckOf(pr);
    return `review/${this.p.epoch}/${pr.head}/${recheck ? recheck.keyPart : "first"}/${reviewer}`;
  }

  /** 主审核会话撞到限额且备用模型可用时，允许停掉主会话改用备用模型 */
  private canFallbackQuota(session: Session, pr: PullRequest): boolean {
    if (session.role !== "review" || session.reviewer === undefined || session.head !== pr.head) return false;
    const reviewer = this.ctx.settings.reviewers.find((r) => r.id === session.reviewer);
    if (!reviewer?.fallback) return false;
    if (reviewer.fallback.account === reviewer.account || (this.ctx.quota[reviewer.fallback.account] ?? 0) > this.ctx.now) return false;
    const base = this.reviewKey(reviewer.id, pr);
    const prefix = this.key(`${base}/`);
    const fallbackPrefix = this.key(`${base}/fallback/`);
    const lastKey = session.turns.at(-1)?.key;
    if (!lastKey || !lastKey.startsWith(prefix) || lastKey.startsWith(fallbackPrefix)) return false;
    return session.quotaUntil === undefined || this.ctx.now < session.quotaUntil + QUOTA_RESUME_BUFFER;
  }

  /** 审核全部结束后才发布结论，这样能先确认没人动过工作树 */
  private collectReviews(pr: PullRequest): Action[] | undefined {
    const found: { session: Session; reviewer: string; pass: boolean }[] = [];
    for (const { id } of this.ctx.settings.reviewers) {
      if (this.verdictOf(id, pr) !== undefined) continue;
      const base = this.reviewKey(id, pr);
      for (const { session, outcome } of [...this.attempts(base), ...this.attempts(`${base}/fallback`)]) {
        if (outcome.kind === "verdict" && outcome.head === pr.head) found.push({ session, reviewer: id, pass: outcome.pass });
      }
    }
    if (!found.length) return undefined;
    if (this.local.workspace?.clean === false) {
      const began = Math.min(...found.map((f) => f.session.startedAt));
      const othersWrote = this.sessions.some((s) => s.role === "writer" && s.lastActivityAt >= began);
      if (othersWrote) return this.tidy(`tidy/${this.p.epoch}/${pr.head}`, true) ?? [];
      return [{ type: "discard-reviews", sessions: found.map((f) => f.session.id) }];
    }
    const recheck = this.recheckOf(pr);
    const tag = recheck ? { recheck: recheck.token } : {};
    return found.map(({ reviewer, pass }) => ({ type: "verdict", verdict: { reviewer, head: pr.head, pass, ...tag } }));
  }

  private review(missing: FlowSettings["reviewers"], pr: PullRequest): Action[] {
    if (this.local.workspace?.clean === false) return this.tidy(`tidy/${this.p.epoch}/${pr.head}`, true) ?? [];
    const actions: Action[] = [];
    for (const { id, fallback, ...agent } of this.ctx.settings.reviewInParallel ? missing : missing.slice(0, 1)) {
      const base = this.reviewKey(id, pr);
      const fallbackBase = `${base}/fallback`;
      const primaryTried = this.attempts(base);
      const fallbackTried = this.attempts(fallbackBase);
      const primaryLast = primaryTried.at(-1);
      const primaryNeedsAsk = primaryLast !== undefined && this.needsAsk(primaryLast);
      const primaryFailures = primaryTried.filter((a) => a.outcome.kind !== "paused").length;
      const primaryInQuota = (this.ctx.quota[agent.account] ?? 0) > this.ctx.now;
      const fallbackInQuota = fallback !== undefined && (this.ctx.quota[fallback.account] ?? 0) > this.ctx.now;
      const useFallback =
        fallback !== undefined &&
        (fallbackTried.length > 0 ||
          (primaryInQuota && !fallbackInQuota) ||
          (!primaryNeedsAsk && primaryFailures > this.ctx.settings.retries));

      const fallbackReason = useFallback ? (primaryFailures > this.ctx.settings.retries ? "failed" : "quota") : undefined;
      const activeBase = useFallback ? fallbackBase : base;
      const activeAgent = useFallback ? fallback! : agent;
      const tried = useFallback ? fallbackTried : primaryTried;
      const last = tried.at(-1);
      const failures = tried.filter((a) => a.outcome.kind !== "paused").length;
      if (last && this.needsAsk(last)) {
        actions.push({ type: "send", session: last.session.id, key: last.nextAsk, prompt: "verdict" });
      } else if (failures > this.ctx.settings.retries) {
        return [append({ type: "stop", reason: "no_verdict" })];
      } else {
        const recheck = this.recheckOf(pr);
        const prompt: Prompt = !recheck ? "review" : recheck.mode === "updated" ? "recheck-meta" : "recheck";
        actions.push(...this.start(`${activeBase}/${tried.length}`, prompt, "review", activeAgent, { reviewer: id, head: pr.head, ...(fallbackReason && { fallbackReason }) }));
      }
    }
    return actions;
  }

  // ---- 返工 ----

  private newFeedback(pr: PullRequest): string[] {
    return pr.feedback.filter((id) => !this.p.handledFeedback.has(id));
  }

  private rework(cause: ReworkCause, pr: PullRequest): Action[] {
    const { settings } = this.ctx;
    const { reworks } = this.p;
    if (cause === "conflict" && !(settings.fixConflicts && settings.rework.enabled)) {
      return [append({ type: "stop", reason: "conflict" })];
    }
    if (!settings.rework.enabled) {
      return [append({ type: "stop", reason: cause === "ci" ? "ci_failed" : "review_rejected" })];
    }
    // 会话说不用改，问题却还在：再改也是一样
    if (cause !== "feedback" && reworks.some((r) => r.cause === cause && r.head === pr.head && r.result === "declined")) {
      return [append({ type: "stop", reason: "disputed" })];
    }
    if (cause === "review" && this.rejections() >= settings.rework.rows.length) return [append({ type: "stop", reason: "rework_exhausted" })];
    if ((cause === "ci" || cause === "conflict") && this.failedFixes(pr) >= settings.fixAttempts) return [append({ type: "stop", reason: "fix_exhausted" })];
    return [append({ type: "rework", cause, head: pr.head, feedback: this.newFeedback(pr) })];
  }

  /** 返工次数：只算审核不过 */
  private rejections(): number {
    return this.p.reworks.filter((r) => r.cause === "review").length;
  }

  /** CI 和冲突连续修了几次还没好。有审核结论说明修好过，有新评论说明人看过，都重新数 */
  private failedFixes(pr: PullRequest): number {
    const reviewed = (head: string) => pr.verdicts.some((v) => v.head === head);
    if (this.newFeedback(pr).length || reviewed(pr.head)) return 0;
    let n = 0;
    for (const r of this.p.reworks.toReversed()) {
      if (r.cause === "review" || r.cause === "feedback") break;
      n++;
      if (r.feedback.length || reviewed(r.head)) break;
    }
    return n;
  }

  // ---- 会话 ----

  private key(rest: string): string {
    return `${this.task.ref}/${this.round}/${rest}`;
  }

  /** 同一件活的历次尝试，都已结束 */
  private attempts(base: string): { session: Session; outcome: Outcome; asks: number; nextAsk: string }[] {
    const found: { session: Session; outcome: Outcome; asks: number; nextAsk: string }[] = [];
    for (let n = 0; ; n++) {
      const key = this.key(`${base}/${n}`);
      const session = this.sessions.find((s) => s.turns.some((t) => t.key === key));
      if (!session) return found;
      const asked = session.turns.filter((t) => t.key === `${key}/ask` || t.key.startsWith(`${key}/ask/`));
      const turn = asked.at(-1) ?? session.turns.find((t) => t.key === key)!;
      const asks = asked.length;
      found.push({
        session,
        outcome: turn.outcome ?? { kind: "crashed" },
        asks,
        nextAsk: asks === 0 ? `${key}/ask` : `${key}/ask/${asks + 1}`,
      });
    }
  }

  private needsAsk(attempt: { outcome: Outcome; asks: number }): boolean {
    return attempt.outcome.kind === "malformed" && attempt.asks < this.ctx.settings.asks;
  }

  /** 派一件改代码的活。返回结果，或者为了得到结果现在要做的事。 */
  private writer(base: string, prompt: Prompt, agent: Agent, continueOriginal: boolean): Turned {
    const tried = this.attempts(base);
    const last = tried.at(-1);
    if (last && last.outcome.kind !== "crashed" && last.outcome.kind !== "paused" && last.outcome.kind !== "malformed") {
      return last.outcome;
    }
    if (last && this.needsAsk(last)) {
      return [{ type: "send", session: last.session.id, key: last.nextAsk, prompt: "result" }];
    }
    const failures = tried.filter((a) => a.outcome.kind === "crashed" || a.outcome.kind === "malformed").length;
    if (failures > this.ctx.settings.retries) {
      return [append({ type: "stop", reason: last?.outcome.kind === "malformed" ? "no_result" : "session_crashed" })];
    }
    if (last?.outcome.kind === "paused") {
      return [{ type: "send", session: last.session.id, key: this.key(`${base}/${tried.length}`), prompt }];
    }
    const original = this.lastWriter();
    if (continueOriginal && !tried.length && original) {
      return [{ type: "send", session: original.id, key: this.key(`${base}/0`), prompt }];
    }
    return this.start(`${base}/${tried.length}`, prompt, "writer", agent);
  }

  private lastWriter(): Session | undefined {
    return lastWriter(this.sessions);
  }

  /** 还没对当前提交给出结论的审核者 */
  reviewersLeft(): number {
    return this.pr ? this.ctx.settings.reviewers.filter((r) => this.verdictOf(r.id, this.pr!) === undefined).length : 0;
  }

  private start(
    key: string,
    prompt: Prompt,
    role: Session["role"],
    agent: Agent,
    extra: { reviewer?: string; head?: string; fallbackReason?: "quota" | "failed" } = {},
  ): Action[] {
    if ((this.ctx.quota[agent.account] ?? 0) > this.ctx.now) {
      this.quotaHeld = true;
      return [];
    }
    return [{ type: "start", key: this.key(key), prompt, role, agent, ...extra }];
  }

  private settleClean(base: string): Action[] | undefined {
    return this.settleTidy(`${base}/tidy`, true);
  }

  private settleTidy(base: string, requireClean: boolean): Action[] | undefined {
    const dirty = this.local.workspace?.clean === false;
    const tried = this.attempts(base);
    if (!tried.length && !(requireClean && dirty)) return undefined;
    return this.tidy(base, dirty);
  }

  /** 工作树里有没提交或没推送的内容：让最近改代码的会话处理并按输出协议结案，程序不丢弃 */
  private tidy(base: string, dirty: boolean): Action[] | undefined {
    const writer = this.lastWriter();
    const tried = this.attempts(base);
    const last = tried.at(-1);
    if (last) {
      if (last.outcome.kind === "question") return [append({ type: "stop", reason: "needs_answer" })];
      if (last.outcome.kind === "finished" || last.outcome.kind === "declined") {
        return dirty ? [append({ type: "stop", reason: "unpushed" })] : undefined;
      }
      if (this.needsAsk(last)) {
        return [{ type: "send", session: last.session.id, key: last.nextAsk, prompt: "result" }];
      }
      const failures = tried.filter((a) => a.outcome.kind === "crashed" || a.outcome.kind === "malformed").length;
      if (failures > this.ctx.settings.retries) {
        return [append({ type: "stop", reason: dirty ? "unpushed" : last.outcome.kind === "malformed" ? "no_result" : "session_crashed" })];
      }
    }
    if (!writer) return dirty ? [append({ type: "stop", reason: "unpushed" })] : undefined;
    const target = last?.outcome.kind === "paused" ? last.session.id : writer.id;
    return [{ type: "send", session: target, key: this.key(`${base}/${tried.length}`), prompt: "tidy" }];
  }

  /** 人正在操作时让开；暂停时不启动会话 */
  private restrain(step: Action[]): Action[] {
    const { now, paused } = this.ctx;
    const human = this.sessions.some((s) => s.humanAt !== undefined && now - s.humanAt < HUMAN_QUIET);
    return step.filter((a) => {
      if (paused && (a.type === "start" || a.type === "send" || a.type === "resume")) return false;
      if (!human) return true;
      if (a.type === "append") return a.entry.type !== "stop";
      return !(a.type === "send" || a.type === "stop" || a.type === "discard-reviews" ||
        (a.type === "start" && a.role === "writer"));
    });
  }

  // ---- 收尾和标签 ----

  private done(): Action[] {
    if (!this.p.handedOver) return [append({ type: "handed-over" })];
    const labelAt = continueLabel(this.task, this.p);
    return labelAt !== undefined && this.ctx.granted ? [append({ type: "continue", labelAt })] : [];
  }

  private off(): Action[] {
    const labels = this.labels();
    if (!this.p.off) return [...stopAll(this.local, this.ctx), ...labels, append({ type: "off" })];
    const labelAt = continueLabel(this.task, this.p);
    if (labelAt !== undefined && this.ctx.granted) return [append({ type: "continue", labelAt })];
    return [...stopAll(this.local, this.ctx), ...labels];
  }

  private end(): Action[] {
    const actions = [...stopAll(this.local, this.ctx), ...this.labels()];
    const resume = this.pr?.state === "open" ? this.pr.labels["auto:resume"] : undefined;
    if (this.task.issue?.open === false && resume !== undefined && !this.staleResume().length) {
      actions.push({ type: "note", target: "pr", key: "reopen-issue", value: String(resume) });
    }
    const { workspace, sessions } = this.local;
    if (!workspace || !this.ctx.settings.archive || sessions.some((s) => s.state === "running" || s.state === "unknown")) return actions;
    const target = this.task.issue ? "issue" : "pr";
    if (workspace.clean) actions.push({ type: "archive" });
    else actions.push({ type: "note", target, key: "not-archived", value: String(this.round) });
    return actions;
  }

  /** 前置都进了主干就改目标；还没进就写明先合并谁 */
  private mergeOrder(): Action[] {
    const deps = this.task.issue?.dependencies;
    if (!this.pr?.stacked || !deps || deps === "unreadable") return [];
    const waiting = deps.filter((d) => dependencyState(d) !== "landed");
    if (!waiting.length) {
      const told = this.task.notes["merge-order"] !== undefined;
      return [...(told ? [{ type: "note", target: "pr", key: "merge-order", value: "landed" } as const] : []), { type: "retarget" }];
    }
    if (this.stage !== "done") return [];
    const value = waiting.map((d) => (dependencyState(d) === "void" ? `${d.number}!` : `${d.number}`)).join(",");
    return [{ type: "note", target: "pr", key: "merge-order", value }];
  }

  /** 用过的、打错地方的指令标签 */
  private commands(): Action[] {
    const { issue, pr } = this.task;
    const since = currentClaim(this.task)!.since;
    const actions: Action[] = [];
    const queued = issue?.labels["auto:queued"];
    if (this.pr && queued !== undefined && queued > since) {
      actions.push({ type: "note", target: "issue", key: "use-resume", value: String(queued) });
      if (this.stage === "done") actions.push({ type: "label", target: "issue", add: [], remove: ["auto:queued"] });
    }
    const misplaced = issue && pr?.labels["auto:release"];
    if (misplaced) {
      actions.push({ type: "note", target: "pr", key: "release-on-issue", value: String(misplaced) });
      actions.push({ type: "label", target: "pr", add: [], remove: ["auto:release"] });
    }
    const target = issue ? "issue" : "pr";
    const release = (issue ?? pr)?.labels["auto:release"];
    if (release !== undefined && release <= since) actions.push({ type: "label", target, add: [], remove: ["auto:release"] });
    return actions;
  }

  private labels(): Action[] {
    // 交出去之后，状态标签由人处理
    if (this.stage === "done" && this.p.handedOver) return [];
    const { issue, pr } = this.task;
    const actions: Action[] = [];
    const wanted = this.wantedStatus();
    // 先 PR 后 Issue：后续单只看 Issue 的 auto:done
    if (pr && this.pr && wanted.pr !== "keep") {
      actions.push(...converge("pr", pr.labels, PR_STATUS, wanted.pr, this.quotaHeld, this.staleResume()));
    }
    if (issue && wanted.issue !== "keep") {
      actions.push(...converge("issue", issue.labels, ISSUE_STATUS, wanted.issue, this.quotaHeld, []));
    }
    return actions;
  }

  private staleResume(): Label[] {
    const at = this.pr?.labels["auto:resume"];
    if (at === undefined || this.stage === "off") return [];
    if (this.stage === "ended") return at > endedAt(this.task, this.p)! ? [] : ["auto:resume"];
    const waiting = ["blocked", "failed", "done"].includes(this.stage) && continueLabel(this.task, this.p) !== undefined;
    return waiting ? [] : ["auto:resume"];
  }

  private wantedStatus(): { issue: Label | undefined | "keep"; pr: Label | undefined | "keep" } {
    const queued = this.task.issue?.labels["auto:queued"];
    switch (this.stage) {
      case "developing":
        return { issue: "auto:in-progress", pr: undefined };
      case "checking":
        return { issue: "auto:in-progress", pr: "auto:reviewing" };
      case "fixing":
        return { issue: "auto:in-progress", pr: "auto:fixing" };
      case "blocked":
      case "failed": {
        // 人打的“继续”马上就会用掉，先不当成多余的标签清走；等着转走的单由接手的机器继续，不用留
        const continuing = !this.pr && releaseRequestedAt(this.task) === undefined && continueLabel(this.task, this.p) !== undefined;
        return { issue: continuing ? "keep" : this.stage === "blocked" ? "auto:blocked" : "auto:failed", pr: "auto:stopped" };
      }
      case "done":
        return { issue: "auto:done", pr: "auto:ready" };
      case "ended": {
        const requeued = queued !== undefined && queued > endedAt(this.task, this.p)!;
        if (this.pr?.state === "merged") {
          const labels = this.task.issue?.labels ?? {};
          const unfinished = (["auto:in-progress", "auto:blocked", "auto:failed"] as const).some((l) => labels[l] !== undefined);
          return { issue: unfinished && !requeued ? "auto:done" : "keep", pr: "keep" };
        }
        return { issue: requeued ? "auto:queued" : undefined, pr: undefined };
      }
      default:
        return { issue: undefined, pr: undefined };
    }
  }
}

/** 返工“回原会话”时回到哪个：人指定的，或者最近改代码的，包括人开的 */
export function lastWriter(sessions: Session[]): Session | undefined {
  const usedAt = (s: Session) => Math.max(s.lastActivityAt, s.chosenAt ?? 0);
  return sessions.filter((s) => s.role === "writer").reduce<Session | undefined>((a, b) => (a && usedAt(a) >= usedAt(b) ? a : b), undefined);
}

export function reviewersLeft(task: Task, settings: FlowSettings): number {
  return new Decision(task, { sessions: [] }, { machine: "", now: 0, settings, granted: false, paused: false, quota: {} }).reviewersLeft();
}

function append(entry: JournalEntry): Action {
  return { type: "append", entry };
}

function converge(
  target: "issue" | "pr",
  labels: Labels,
  statuses: readonly Label[],
  status: Label | undefined,
  quota: boolean,
  alsoRemove: Label[],
): Action[] {
  const add: Label[] = [];
  const remove: Label[] = [...alsoRemove];
  if (status && labels[status] === undefined) add.push(status);
  for (const l of statuses) if (l !== status && labels[l] !== undefined) remove.push(l);
  if (quota && labels["auto:quota"] === undefined) add.push("auto:quota");
  if (!quota && labels["auto:quota"] !== undefined) remove.push("auto:quota");
  return add.length || remove.length ? [{ type: "label", target, add, remove }] : [];
}

/** 会话正在做的那一步的超时；人自己开的会话、已经去掉的审核者按开发算 */
function timeoutOf(session: Session, { dev, rework, reviewers }: FlowSettings["timeouts"]): Time {
  if (session.reviewer !== undefined) return reviewers[session.reviewer] ?? dev;
  return session.turns.at(-1)?.key.split("/")[2] === "rework" ? rework : dev;
}

/** 从派活的 key 认出会话的角色，和 reviewKey / triageKey 对应 */
export function roleOf(key: string): Pick<Session, "role" | "reviewer" | "head"> {
  if (key.startsWith("triage:")) return { role: "triage" };
  const [, , step, , head, , reviewer] = key.split("/");
  return step === "review" && head !== undefined && reviewer !== undefined ? { role: "review", reviewer, head } : { role: "writer" };
}
