/** Bug 自动分诊：筛选入口 Issue、多机抢单、只读核查、按三档落标签并控制每日放行上限。不引用编程工具或 Electron。 */
import type { PauseMode, TriageMode, TriageSettings } from "../shared/settings.ts";
import type { Forge, TriageCandidate, TriageClaim } from "./forge/forge.ts";
import { triageClaimText, triageFailedText, triageResultText } from "./forge/texts.ts";
import { ISSUE_STATUS, QUOTA_RESUME_BUFFER, type Agent, type FlowSettings, type Label, type Time, type TriageDecision, type TriageRecord, type TriageSeverity } from "./model.ts";
import { triageFormatPrompt, triagePrompt } from "./prompts.ts";
import type { LocalTriage, Sessions, TriageMark } from "./sessions/sessions.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const STUCK = 10 * MINUTE;

const clocks = new Map<string, Intl.DateTimeFormat>();

function wallClock(at: number, timezone: string): number {
  let format = clocks.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    clocks.set(timezone, format);
  }
  const parts = format.formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
}

/** 算出指定时区里 now 所在自然日 00:00:00 对应的 UTC 毫秒数 */
export function dayStartAt(now: Time, timezone: string): Time {
  const wall = wallClock(now, timezone);
  const wallDay = Math.floor(wall / DAY) * DAY;
  const guess = wallDay - (wall - now);
  return wallDay - (wallClock(guess, timezone) - guess);
}

/** 标签时间只用于排序和多机认领。已有结论后，只有新的明确重分诊请求能再触发。 */
export function triageTriggerAt(candidate: TriageCandidate, config: Pick<TriageSettings, "labels">): Time | undefined {
  if (!candidate.open || candidate.internal || candidate.labels["auto:bug-triaged"] !== undefined) return undefined;
  if (ISSUE_STATUS.some((label) => candidate.labels[label] !== undefined)) return undefined;
  const matched = config.labels.map((label) => candidate.entryLabels[label]).filter((at) => at !== undefined);
  if (!matched.length) return undefined;
  const last = candidate.triage.at(-1);
  const request = candidate.retriageAt;
  if (last && (request === undefined || request <= Math.max(last.at, last.triggerAt))) return undefined;
  return Math.max(...matched, request ?? 0);
}

export interface ResolvedTriage {
  targetLabel: Extract<Label, "auto:queued" | "auto:bug-pending" | "auto:bug-skipped">;
  autoQueued: boolean;
  downgraded?: "suggest" | "daily_limit";
}

/** 根据分诊裁决、项目模式和当日已放行数量，决定最终落哪个标签 */
export function resolveTriageOutcome(
  decision: TriageDecision,
  _severity: TriageSeverity,
  config: { mode: TriageMode; dailyLimit: number },
  dailyUsed: number,
): ResolvedTriage {
  if (decision === "skip") return { targetLabel: "auto:bug-skipped", autoQueued: false };
  if (decision === "ask") return { targetLabel: "auto:bug-pending", autoQueued: false };
  if (config.mode !== "auto") return { targetLabel: "auto:bug-pending", autoQueued: false, downgraded: "suggest" };
  if (dailyUsed >= config.dailyLimit) return { targetLabel: "auto:bug-pending", autoQueued: false, downgraded: "daily_limit" };
  return { targetLabel: "auto:queued", autoQueued: true };
}

export function triageWinner(claims: TriageClaim[], triggerAt: Time): TriageClaim | undefined {
  return claims.filter((c) => c.triggerAt === triggerAt).sort((a, b) => a.id - b.id)[0];
}

export interface TriageProject {
  repo: string;
  trunk: string;
  dryRun: boolean;
  pause: PauseMode;
  triage: TriageSettings;
  joinTriage: boolean;
  settings: Pick<FlowSettings, "retries" | "asks">;
  forge: Forge;
  sessions: Sessions;
}

export interface TriageContext {
  machine: { id: string; name: string };
  pause: PauseMode;
  quota?: Record<string, Time>;
}

export interface ActiveTriageView {
  workspaceId: string;
  sessionId?: string;
  model?: string;
  quota: boolean;
  quotaUntil?: Time;
  phase?: string;
}

const agentOf = ({ model, thinking, mode }: { model: string; thinking?: string | undefined; mode?: string | undefined }): Agent => ({
  model,
  account: model.split("/")[0]!,
  ...(thinking && { thinking }),
  ...(mode && { mode }),
});

const baseKeyOf = (mark: TriageMark) => `triage:${mark.issue}/${mark.triggerAt}`;
const branchOf = (issue: number, triggerAt: Time) => `auto/triage-${issue}-${new Date(triggerAt).toISOString().slice(0, 16).replace(/\D/g, "")}`;

export class TriageRunner {
  private readonly o: { log(message: string): void; wait(): Promise<void>; now(): Time };
  /** 面板展示用的本机进行中分诊快照，按 `${repo}/issue:${issue}` 索引 */
  private readonly active = new Map<string, ActiveTriageView>();
  /** 只读试跑去重 */
  private readonly drySeen = new Set<string>();

  constructor(options: { log(message: string): void; wait(): Promise<void>; now(): Time }) {
    this.o = options;
  }

  viewOf(repo: string, issue: number): ActiveTriageView | undefined {
    return this.active.get(`${repo}/issue:${issue}`);
  }

  /** 本机当前分诊工作区占用的限额冷却 */
  quotas(): Record<string, Time> {
    return {};
  }

  async round(project: TriageProject, ctx: TriageContext): Promise<void> {
    const { forge, sessions, triage } = project;
    if (!forge.triageCandidates || !forge.triageClaims || !forge.claimTriage || !forge.triageResult) return;
    if (project.dryRun) {
      await this.rehearse(project);
      return;
    }
    if (!sessions.triages || !sessions.startTriage || !sessions.settleTriage) return;

    const pauseAll = ctx.pause === "all" || project.pause === "all";
    const pauseNew = ctx.pause !== "off" || project.pause !== "off";
    const running = await sessions.triages();
    const stillActive: LocalTriage[] = [];
    const seenKeys = new Set<string>();

    for (const item of running) {
      try {
        const result = await this.follow(project, ctx, item, pauseAll);
        if (!result.done) {
          stillActive.push(item);
          const key = `${project.repo}/issue:${item.mark.issue}`;
          seenKeys.add(key);
          this.active.set(key, viewFrom(item, result.phase));
        }
      } catch (error) {
        this.say(project, item.mark.issue, `跟进出错，下一轮再试：${messageOf(error)}`);
        stillActive.push(item);
        const key = `${project.repo}/issue:${item.mark.issue}`;
        seenKeys.add(key);
        this.active.set(key, viewFrom(item));
      }
    }

    for (const key of [...this.active.keys()]) {
      if (key.startsWith(`${project.repo}/`) && !seenKeys.has(key)) this.active.delete(key);
    }

    // 每台机器在每个项目同时最多分诊 1 张单；关了分诊或暂停接新单就不认领新的
    if (stillActive.length > 0 || triage.mode === "off" || !project.joinTriage || pauseNew) return;

    const candidates = await forge.triageCandidates(triage.labels);
    const eligible = candidates
      .map((candidate) => ({ candidate, triggerAt: triageTriggerAt(candidate, triage) }))
      .filter((x): x is { candidate: TriageCandidate; triggerAt: Time } => x.triggerAt !== undefined)
      .sort((a, b) => a.triggerAt - b.triggerAt || a.candidate.number - b.candidate.number);

    for (const { candidate, triggerAt } of eligible) {
      const started = await this.claimAndStart(project, ctx, candidate, triggerAt);
      if (started) {
        const latest = (await sessions.triages()).find((t) => t.mark.issue === candidate.number && t.mark.triggerAt === triggerAt);
        if (latest) this.active.set(`${project.repo}/issue:${candidate.number}`, viewFrom(latest));
        break;
      }
    }
  }

  private async rehearse(project: TriageProject): Promise<void> {
    const { forge, triage } = project;
    if (triage.mode === "off" || !forge.triageCandidates) return;
    const candidates = await forge.triageCandidates(triage.labels);
    const nextKeys = new Set<string>();
    for (const c of candidates) {
      const triggerAt = triageTriggerAt(c, triage);
      if (triggerAt === undefined) continue;
      const key = `${project.repo}#${c.number}@${triggerAt}`;
      nextKeys.add(key);
      if (!this.drySeen.has(key)) {
        this.drySeen.add(key);
        this.o.log(`[只读] ${project.repo} #${c.number} 启用后会进行 Bug 自动分诊（${triage.mode === "auto" ? "自动放行模式" : "仅建议模式"}）`);
      }
    }
    for (const key of [...this.drySeen]) if (key.startsWith(`${project.repo}#`) && !nextKeys.has(key)) this.drySeen.delete(key);
  }

  private async claimAndStart(project: TriageProject, ctx: TriageContext, candidate: TriageCandidate, triggerAt: Time): Promise<boolean> {
    const { forge, sessions, triage } = project;
    const { number, title } = candidate;
    let claims = await forge.triageClaims!(number);
    if (!triageWinner(claims, triggerAt)) {
      await forge.claimTriage!(number, ctx.machine, triggerAt, triageClaimText(ctx.machine.name, triggerAt));
      await this.o.wait();
      claims = await forge.triageClaims!(number);
    }
    const mine = claims.filter((c) => c.triggerAt === triggerAt && c.machine === ctx.machine.id).map((c) => c.id);
    if (triageWinner(claims, triggerAt)?.machine !== ctx.machine.id) {
      if (mine.length) await forge.dropRunClaims(mine);
      return false;
    }

    // 等待认领期间入口、人工标记或结论都可能变化，只能启动刚才认领的那一轮。
    const [fresh] = await forge.triageCandidates!(triage.labels, number);
    if (!fresh || fresh.number !== number || triageTriggerAt(fresh, triage) !== triggerAt) {
      if (mine.length) await forge.dropRunClaims(mine);
      return false;
    }

    const primary = agentOf(triage.agent);
    const fallback = triage.fallback ? agentOf(triage.fallback) : undefined;
    const now = this.o.now();
    const primaryLimited = (ctx.quota?.[primary.account] ?? 0) > now;
    const useFallback = primaryLimited && fallback !== undefined && fallback.account !== primary.account && (ctx.quota?.[fallback.account] ?? 0) <= now;
    if (primaryLimited && !useFallback) {
      if (mine.length) await forge.dropRunClaims(mine);
      return false;
    }

    const head = await sessions.trunkHead();
    const mark: TriageMark = { issue: number, title, triggerAt, head, timeout: triage.timeoutMinutes * MINUTE };
    const agent = useFallback ? fallback! : primary;
    const template = useFallback ? (triage.fallback?.prompt ?? triage.prompt) : triage.prompt;
    const attemptKey = `${baseKeyOf(mark)}/${useFallback ? "fallback/0" : "main/0"}`;
    const text = triagePrompt({ repo: project.repo, issue: number, trunk: project.trunk, cli: forge.words.cli }, template);

    await forge.label(number, ["auto:bug-triaging"], ["auto:quota"]);
    await sessions.startTriage!(mark, branchOf(number, triggerAt), {
      key: attemptKey,
      agent,
      title: `分诊 #${number}${useFallback ? "（备用）" : ""}`,
      text,
      ...(useFallback && { fallbackReason: "quota" }),
    });
    this.say(project, number, `开始分诊（${agent.model}${useFallback ? "，主模型限额已切备用" : ""}）`);
    return true;
  }

  private async follow(
    project: TriageProject,
    ctx: TriageContext,
    item: LocalTriage,
    pauseAll: boolean,
  ): Promise<{ done: boolean; phase?: string }> {
    const { forge, sessions, triage } = project;
    const { mark, sessions: all, clean } = item;
    const now = this.o.now();
    const baseKey = baseKeyOf(mark);

    // 确认单子没有被人工关闭或直接手动改状态
    const current = (await forge.read(`issue:${mark.issue}`)).task;
    if (!current.issue?.open || current.issue.labels["auto:bug-triaging"] === undefined) {
      for (const s of all) if (s.state === "running" || s.state === "quota") await sessions.stop(s.id);
      await this.dropClaims(forge, mark.issue, mark.triggerAt);
      await sessions.settleTriage!(item, { keep: false });
      return { done: true };
    }

    const primary = agentOf(triage.agent);
    const fallback = triage.fallback ? agentOf(triage.fallback) : undefined;
    const mergedQuota: Record<string, Time> = { ...(ctx.quota ?? {}), ...item.quota };
    const canFallback = (account: string) =>
      fallback !== undefined && fallback.account !== account && (mergedQuota[fallback.account] ?? 0) <= now;

    // 按启动顺序排，最后一个就是当前在推进的会话
    const ordered = [...all].sort((a, b) => a.startedAt - b.startedAt);
    const fallbackSessions = ordered.filter((s) => s.turns.some((t) => t.key.startsWith(`${baseKey}/fallback/`)));
    const mainSessions = ordered.filter((s) => s.turns.some((t) => t.key.startsWith(`${baseKey}/main/`)));
    const onFallback = fallbackSessions.length > 0;
    const latest = ordered.at(-1);

    if (!latest) {
      // 建好工作区还没开出会话时崩溃：重启一次
      await this.launchAttempt(project, mark, "main", 0, primary, triage.prompt);
      return { done: false, phase: "正在启动分诊会话" };
    }

    if (latest.state === "quota") {
      // 主模型撞限额且备用模型可用：停掉主会话立即切换
      if (!onFallback && canFallback(primary.account)) {
        if (latest.stopRequestedAt === undefined || now - latest.stopRequestedAt > STUCK) {
          await sessions.stop(latest.id);
        }
        await this.launchAttempt(project, mark, "fallback", 0, fallback!, triage.fallback?.prompt ?? triage.prompt, "quota");
        this.say(project, mark.issue, `主模型额度用完，切换到备用模型 ${fallback!.model}`);
        return { done: false, phase: "主模型限额，已切备用模型" };
      }
      if (current.issue.labels["auto:quota"] === undefined) await forge.label(mark.issue, ["auto:quota"], []);
      if (!pauseAll && latest.quotaUntil !== undefined && now >= latest.quotaUntil + QUOTA_RESUME_BUFFER) {
        await sessions.resume(latest.id);
        this.say(project, mark.issue, "额度恢复时间已到，发送继续");
      }
      return { done: false, phase: "模型额度用完，等续跑" };
    }

    if (latest.state !== "ended") {
      if (current.issue.labels["auto:quota"] !== undefined) await forge.label(mark.issue, [], ["auto:quota"]);
      if (latest.stopRequestedAt !== undefined && now - latest.stopRequestedAt > STUCK) {
        return { done: await this.fail(project, ctx, item, "分诊会话卡死，而且停不掉，请到编程工具里手动停掉。") };
      }
      if (latest.stopRequestedAt === undefined && now - latest.lastActivityAt > mark.timeout) {
        this.say(project, mark.issue, "分诊超时无动静，停掉");
        await sessions.stop(latest.id);
        return { done: false, phase: "分诊超时，正在停止" };
      }
      return { done: false };
    }

    if (current.issue.labels["auto:quota"] !== undefined) await forge.label(mark.issue, [], ["auto:quota"]);
    const turn = latest.turns.at(-1);
    const outcome = turn?.outcome;

    // 工作树被只读分诊篡改了，这次结论作废
    if (!clean) {
      return this.retryOrFail(project, ctx, item, onFallback, mainSessions.length, fallbackSessions.length, "只读分诊会话修改了工作区文件，结论已作废。", turn?.report);
    }

    if (outcome?.kind === "triage") {
      // 评论成功后写标签可能中断。沿用本轮已记录的放行结果，避免重复计入每日上限。
      const saved = current.triage?.at(-1);
      if (saved && saved.triggerAt === mark.triggerAt && saved.machine === ctx.machine.id &&
          saved.decision === outcome.decision && saved.severity === outcome.severity && saved.autoQueued !== undefined) {
        const queued = saved.autoQueued === true && outcome.decision === "queue" && triage.mode === "auto";
        const target = queued ? "auto:queued" : outcome.decision === "skip" ? "auto:bug-skipped" : "auto:bug-pending";
        return { done: await this.finish(project, item, target, saved.severity) };
      }
      return { done: await this.conclude(project, ctx, item, outcome.decision, outcome.severity, turn?.report ?? "") };
    }

    const maxAsks = project.settings.asks;
    const asksUsed = latest.turns.filter((t) => t.key.includes("/ask/")).length;
    if (outcome?.kind === "malformed" && latest.stopRequestedAt === undefined && asksUsed < maxAsks && sessions.sendTriage) {
      if (pauseAll) return { done: false, phase: "已暂停，等待自动追问" };
      const attemptKey = latest.turns[0]!.key;
      await sessions.sendTriage(latest.id, `${attemptKey}/ask/${asksUsed + 1}`, triageFormatPrompt());
      this.say(project, mark.issue, `未按格式给出分诊结论，第 ${asksUsed + 1}/${maxAsks} 次自动追问`);
      return { done: false, phase: `自动追问第 ${asksUsed + 1} 次` };
    }

    const why = latest.stopRequestedAt !== undefined
      ? "分诊超时无动静，已停止。"
      : outcome?.kind === "malformed"
        ? `自动追问 ${asksUsed} 次后仍未按格式给出分诊结论。`
        : "分诊会话异常中断。";
    return this.retryOrFail(project, ctx, item, onFallback, mainSessions.length, fallbackSessions.length, why, turn?.report, pauseAll);
  }

  private async retryOrFail(
    project: TriageProject,
    ctx: TriageContext,
    item: LocalTriage,
    onFallback: boolean,
    mainCount: number,
    fallbackCount: number,
    why: string,
    report?: string,
    pauseAll = false,
  ): Promise<{ done: boolean; phase?: string }> {
    const { triage, settings } = project;
    const maxAttempts = settings.retries + 1;
    if (pauseAll) return { done: false, phase: "已暂停，等待分诊重试" };

    if (!onFallback && mainCount < maxAttempts && item.clean) {
      await this.launchAttempt(project, item.mark, "main", mainCount, agentOf(triage.agent), triage.prompt);
      this.say(project, item.mark.issue, `${why} 第 ${mainCount}/${settings.retries} 次新开会话重试`);
      return { done: false, phase: `分诊重试第 ${mainCount} 次` };
    }

    const fallback = triage.fallback ? agentOf(triage.fallback) : undefined;
    if (!onFallback && fallback && item.clean) {
      await this.launchAttempt(project, item.mark, "fallback", 0, fallback, triage.fallback?.prompt ?? triage.prompt, "failed");
      this.say(project, item.mark.issue, `主模型分诊失败，切换到备用模型 ${fallback.model}`);
      return { done: false, phase: "主模型失败，已切备用模型" };
    }

    if (onFallback && fallback && fallbackCount < maxAttempts && item.clean) {
      await this.launchAttempt(project, item.mark, "fallback", fallbackCount, fallback, triage.fallback?.prompt ?? triage.prompt, "failed");
      this.say(project, item.mark.issue, `备用模型分诊重试第 ${fallbackCount}/${settings.retries} 次`);
      return { done: false, phase: `备用模型重试第 ${fallbackCount} 次` };
    }

    return { done: await this.fail(project, ctx, item, why, report) };
  }

  private async launchAttempt(
    project: TriageProject,
    mark: TriageMark,
    track: "main" | "fallback",
    attempt: number,
    agent: Agent,
    template: string | undefined,
    fallbackReason?: "quota" | "failed",
  ): Promise<void> {
    const key = `${baseKeyOf(mark)}/${track}/${attempt}`;
    const text = triagePrompt({ repo: project.repo, issue: mark.issue, trunk: project.trunk, cli: project.forge.words.cli }, template);
    await project.sessions.startTriage!(mark, branchOf(mark.issue, mark.triggerAt), {
      key,
      agent,
      title: `分诊 #${mark.issue}${track === "fallback" ? "（备用）" : attempt > 0 ? `（重试 ${attempt}）` : ""}`,
      text,
      ...(fallbackReason && { fallbackReason }),
    });
  }

  private async conclude(
    project: TriageProject,
    ctx: TriageContext,
    item: LocalTriage,
    decision: TriageDecision,
    severity: TriageSeverity,
    report: string,
  ): Promise<true> {
    const { forge, triage } = project;
    const { mark } = item;
    const now = this.o.now();
    const dayStart = dayStartAt(now, triage.timezone);
    const dailyUsed = forge.triageDailyCount ? await forge.triageDailyCount(dayStart) : 0;
    const resolved = resolveTriageOutcome(decision, severity, triage, dailyUsed);
    const record: TriageRecord = {
      decision,
      severity,
      triggerAt: mark.triggerAt,
      at: now,
      autoQueued: resolved.autoQueued,
      ...(resolved.downgraded && { downgraded: resolved.downgraded }),
      machine: ctx.machine.id,
      name: ctx.machine.name,
    };
    const body = triageResultText({
      decision,
      severity,
      autoQueued: resolved.autoQueued,
      ...(resolved.downgraded && { downgraded: resolved.downgraded }),
      machine: ctx.machine.name,
      report,
    });
    // 先发结论评论，再先加目标标签后减 auto:bug-triaging，最后删认领并归档
    await forge.triageResult!(mark.issue, record, body);
    return this.finish(project, item, resolved.targetLabel, severity);
  }

  private async finish(project: TriageProject, item: LocalTriage, target: ResolvedTriage["targetLabel"], severity: TriageSeverity): Promise<true> {
    const { forge, sessions } = project;
    const { mark } = item;
    await forge.label(mark.issue, [target, "auto:bug-triaged"], ["auto:bug-triaging", "auto:quota"]);
    await this.dropClaims(forge, mark.issue, mark.triggerAt);
    await sessions.settleTriage!(item, { keep: false });
    this.say(project, mark.issue, `分诊完成：${target}（${severity}）`);
    return true;
  }

  private async fail(project: TriageProject, ctx: TriageContext, item: LocalTriage, reason: string, report?: string): Promise<true> {
    const { forge, sessions } = project;
    const { mark } = item;
    const record: TriageRecord = {
      decision: "ask",
      severity: "low",
      triggerAt: mark.triggerAt,
      at: this.o.now(),
      machine: ctx.machine.id,
      name: ctx.machine.name,
    };
    await forge.triageResult!(mark.issue, record, triageFailedText({ reason, machine: ctx.machine.name, ...(report && { report }) }));
    await forge.label(mark.issue, ["auto:bug-pending"], ["auto:bug-triaging", "auto:quota"]);
    await this.dropClaims(forge, mark.issue, mark.triggerAt);
    await sessions.settleTriage!(item, { keep: true });
    this.say(project, mark.issue, `分诊失败已转待拍板：${reason}`);
    return true;
  }

  private async dropClaims(forge: Forge, issue: number, triggerAt: Time): Promise<void> {
    const claims = await forge.triageClaims!(issue);
    const stale = claims.filter((c) => c.triggerAt <= triggerAt).map((c) => c.id);
    if (stale.length) await forge.dropRunClaims(stale);
  }

  private say(project: TriageProject, issue: number, message: string): void {
    this.o.log(`${project.repo} #${issue} ${message}`);
  }
}

function viewFrom(item: LocalTriage, phase?: string): ActiveTriageView {
  const latest = [...item.sessions].sort((a, b) => a.startedAt - b.startedAt).at(-1);
  const model = latest ? item.view?.sessions[latest.id]?.model : undefined;
  return {
    workspaceId: item.workspaceId,
    ...(latest && { sessionId: latest.id }),
    ...(model && { model }),
    quota: latest?.state === "quota",
    ...(latest?.quotaUntil !== undefined && { quotaUntil: latest.quotaUntil }),
    ...(phase && { phase }),
  };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
