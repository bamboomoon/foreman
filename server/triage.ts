/** Bug 自动分诊：筛选入口 Issue、多机抢单、只读核查、按三档落标签并控制每日放行上限。不引用编程工具或 Electron。 */
import type { PauseMode, TriageMode, TriageSettings } from "../shared/settings.ts";
import type { Forge, TriageCandidate, TriageClaim } from "./forge/forge.ts";
import { triageClaimText, triageFailedText, triageResultText } from "./forge/texts.ts";
import { ISSUE_STATUS, QUOTA_RESUME_BUFFER, type Agent, type FlowSettings, type Label, type Time, type TriageDecision, type TriageRecord, type TriageSeverity } from "./model.ts";
import { triageFormatPrompt, triagePrompt } from "./prompts.ts";
import type { LocalTriage, Sessions, TriageMark, TriageMember } from "./sessions/sessions.ts";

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
  severity: TriageSeverity,
  config: { mode: TriageMode; dailyLimit: number },
  dailyUsed: number,
): ResolvedTriage {
  if (decision === "skip") return { targetLabel: "auto:bug-skipped", autoQueued: false };
  if (decision === "ask" || (severity !== "p0" && severity !== "p1")) return { targetLabel: "auto:bug-pending", autoQueued: false };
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

type PendingMember = TriageMember & { quota?: boolean };
const membersOf = (mark: TriageMark): TriageMember[] => [mark, ...(mark.others ?? [])];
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
    const views = new Map<string, ActiveTriageView>();
    const show = (item: LocalTriage, members: TriageMember[], phase?: string) => {
      const view = viewFrom(item, phase);
      for (const member of members) views.set(`${project.repo}/issue:${member.issue}`, view);
    };

    let busy = false;
    for (const item of running) {
      try {
        const pending = await this.pending(project, ctx, membersOf(item.mark));
        const result = await this.follow(project, ctx, item, pending, pauseAll);
        if (!result.done) {
          busy = true;
          show(item, pending, result.phase);
        }
      } catch (error) {
        this.say(project, item.mark.issue, `跟进出错，下一轮再试：${messageOf(error)}`);
        busy = true;
        show(item, membersOf(item.mark));
      }
    }
    for (const key of this.active.keys()) if (key.startsWith(`${project.repo}/`)) this.active.delete(key);
    for (const [key, view] of views) this.active.set(key, view);
    if (busy || triage.mode === "off" || !project.joinTriage || pauseNew) return;

    // 每次从仍符合条件的单中取第一页。上一批完成后会移出候选集，按偏移量翻页会漏单。
    const candidates = await forge.triageCandidates(triage.labels);
    const eligible = candidates.flatMap((c): TriageMember[] => {
      const triggerAt = triageTriggerAt(c, triage);
      return triggerAt === undefined ? [] : [{ issue: c.number, triggerAt, title: c.title }];
    }).sort((a, b) => a.triggerAt - b.triggerAt || a.issue - b.issue);
    if (!eligible.length) return;
    const batch = await this.claimAndStart(project, ctx, eligible.slice(0, Math.min(20, triage.batchSize)));
    if (!batch) return;
    const latest = (await sessions.triages()).find((t) => baseKeyOf(t.mark) === baseKeyOf(batch.mark));
    if (latest) {
      const view = viewFrom(latest);
      for (const member of batch.members) this.active.set(`${project.repo}/issue:${member.issue}`, view);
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

  private async claimAndStart(project: TriageProject, ctx: TriageContext, page: TriageMember[]) {
    const { forge, sessions, triage } = project;
    const primary = agentOf(triage.agent);
    const fallback = triage.fallback ? agentOf(triage.fallback) : undefined;
    const now = this.o.now();
    const limited = (ctx.quota?.[primary.account] ?? 0) > now;
    if (limited && (!fallback || (ctx.quota?.[fallback.account] ?? 0) > now)) return;

    // 每张单单独竞选，一批只等一次。任一机器只能带着自己胜出的那部分开启会话。
    let claimed = false;
    for (const { issue, triggerAt } of page) {
      if (!triageWinner(await forge.triageClaims!(issue), triggerAt)) {
        await forge.claimTriage!(issue, ctx.machine, triggerAt, triageClaimText(ctx.machine.name, triggerAt));
        claimed = true;
      }
    }
    if (claimed) await this.o.wait();
    const won: TriageMember[] = [];
    for (const member of page) {
      const { issue, triggerAt } = member;
      const claims = await forge.triageClaims!(issue);
      if (triageWinner(claims, triggerAt)?.machine === ctx.machine.id) {
        won.push(member);
        continue;
      }
      const mine = claims.filter((c) => c.triggerAt === triggerAt && c.machine === ctx.machine.id);
      if (mine.length) await forge.dropRunClaims(mine.map((c) => c.id));
    }
    const [first, ...others] = won;
    if (!first) return;
    const mark: TriageMark = { ...first, ...(others.length && { others }), head: await sessions.trunkHead(), timeout: triage.timeoutMinutes * MINUTE };
    // 在第一张单打上分诊中之前持久化批次，部分写入后重启也能找到它。
    await sessions.prepareTriage?.(mark, branchOf(mark.issue, mark.triggerAt));
    // 创建工作树和执行初始化脚本可能耗时数分钟，写分诊标签前再核对一次。
    const members: TriageMember[] = [];
    for (const member of won) {
      const { issue, triggerAt } = member;
      const [fresh] = await forge.triageCandidates!(triage.labels, issue);
      const claims = fresh?.claims ?? await forge.triageClaims!(issue);
      if (fresh?.number !== issue || triageTriggerAt(fresh, triage) !== triggerAt ||
          triageWinner(claims, triggerAt)?.machine !== ctx.machine.id) {
        const mine = claims.filter((c) => c.triggerAt === triggerAt && c.machine === ctx.machine.id);
        if (mine.length) await forge.dropRunClaims(mine.map((c) => c.id));
        continue;
      }
      await forge.label(issue, ["auto:bug-triaging"], ["auto:quota"]);
      members.push(member);
    }
    if (!members.length) return;
    const agent = limited ? fallback! : primary;
    await this.launchAttempt(project, mark, members, limited ? "fallback" : "main", 0, agent,
      limited ? triage.fallback?.prompt ?? triage.prompt : triage.prompt, limited ? "quota" : undefined);
    this.say(project, first.issue, `开始分诊 ${members.length} 张（${agent.model}）`);
    return { mark, members };
  }

  /** 只保留仍由本机认领的未完成单。单张关闭、人工接管或另一批重新认领不影响同批其他单。 */
  private async pending(project: TriageProject, ctx: TriageContext, members: TriageMember[]): Promise<PendingMember[]> {
    const { forge, triage } = project;
    const pending: PendingMember[] = [];
    for (const member of members) {
      const { issue, triggerAt } = member;
      const [current] = await forge.triageCandidates!(triage.labels, issue);
      if (!current || current.number !== issue) continue;
      const claims = current.claims ?? await forge.triageClaims!(issue);
      if (triageWinner(claims, triggerAt)?.machine !== ctx.machine.id) continue;
      const labels = current.labels;
      const active = labels["auto:bug-triaging"] !== undefined;
      const taken = ISSUE_STATUS.some((key) => key !== "auto:bug-triaging" && labels[key] !== undefined);
      if (!active || !current.open || current.internal || taken || labels["auto:bug-triaged"] !== undefined) {
        if (active) await forge.label(issue, [], ["auto:bug-triaging"]);
        await this.dropClaims(forge, issue, triggerAt);
        continue;
      }
      // 评论成功后写标签中断，重用已记录的决定，不能再次扣减名额。
      const saved = current.triage.at(-1);
      if (saved?.triggerAt === triggerAt && saved.machine === ctx.machine.id) {
        const queued = saved.autoQueued === true && saved.decision === "queue" && triage.mode === "auto";
        const target = queued ? "auto:queued" : saved.decision === "skip" ? "auto:bug-skipped" : "auto:bug-pending";
        await this.finish(forge, member, target, saved.autoQueued !== undefined);
        continue;
      }
      const before = { ...labels };
      delete before["auto:bug-triaging"];
      if (triageTriggerAt({ ...current, labels: before }, triage) !== triggerAt) {
        await forge.label(issue, [], ["auto:bug-triaging", "auto:quota"]);
        await this.dropClaims(forge, issue, triggerAt);
        continue;
      }
      pending.push({ ...member, quota: labels["auto:quota"] !== undefined });
    }
    return pending;
  }

  private async follow(
    project: TriageProject,
    ctx: TriageContext,
    item: LocalTriage,
    pending: PendingMember[],
    pauseAll: boolean,
  ): Promise<{ done: boolean; phase?: string }> {
    const { forge, sessions, triage } = project;
    const { mark, sessions: all, clean } = item;
    const now = this.o.now();
    const baseKey = baseKeyOf(mark);

    if (!pending.length) {
      for (const s of all) if (s.state === "running" || s.state === "quota") await sessions.stop(s.id);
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
      await this.launchAttempt(project, mark, pending, "main", 0, primary, triage.prompt);
      return { done: false, phase: "正在启动分诊会话" };
    }

    if (latest.state === "quota") {
      // 主模型撞限额且备用模型可用：停掉主会话立即切换
      if (!onFallback && canFallback(primary.account)) {
        if (latest.stopRequestedAt === undefined || now - latest.stopRequestedAt > STUCK) {
          await sessions.stop(latest.id);
        }
        await this.launchAttempt(project, mark, pending, "fallback", 0, fallback!, triage.fallback?.prompt ?? triage.prompt, "quota");
        this.say(project, mark.issue, `主模型额度用完，切换到备用模型 ${fallback!.model}`);
        return { done: false, phase: "主模型限额，已切备用模型" };
      }
      await this.setQuota(forge, pending, true);
      if (!pauseAll && latest.quotaUntil !== undefined && now >= latest.quotaUntil + QUOTA_RESUME_BUFFER) {
        await sessions.resume(latest.id);
        this.say(project, mark.issue, "额度恢复时间已到，发送继续");
      }
      return { done: false, phase: "模型额度用完，等续跑" };
    }

    if (latest.state !== "ended") {
      await this.setQuota(forge, pending, false);
      if (latest.stopRequestedAt !== undefined && now - latest.stopRequestedAt > STUCK) {
        return { done: await this.fail(project, ctx, item, pending, "分诊会话卡死，而且停不掉，请到编程工具里手动停掉。") };
      }
      if (latest.stopRequestedAt === undefined && now - latest.lastActivityAt > mark.timeout) {
        this.say(project, mark.issue, "分诊超时无动静，停掉");
        await sessions.stop(latest.id);
        return { done: false, phase: "分诊超时，正在停止" };
      }
      return { done: false };
    }

    await this.setQuota(forge, pending, false);
    const turn = latest.turns.at(-1);
    const outcome = turn?.outcome;

    // 工作树被只读分诊篡改了，这次结论作废
    if (!clean) {
      return this.retryOrFail(project, ctx, item, pending, onFallback, mainSessions.length, fallbackSessions.length, "只读分诊会话修改了工作区文件，结论已作废。", turn?.report);
    }

    const results = outcome?.kind === "triageBatch" ? outcome.results
      : outcome?.kind === "triage" && !mark.others?.length
        ? [{ ...outcome, issue: mark.issue, report: turn?.report ?? "" }] : [];
    if (results.length) {
      const used = new Map<Time, number>();
      for (const member of [...pending]) {
        const result = results.find((r) => r.issue === member.issue);
        if (!result) continue;
        await this.conclude(project, ctx, member, result.decision, result.severity, result.report, used);
        pending.splice(pending.indexOf(member), 1);
      }
      if (!pending.length) {
        await sessions.settleTriage!(item, { keep: false });
        return { done: true };
      }
    }

    const incomplete = outcome?.kind === "malformed" || outcome?.kind === "triageBatch" || outcome?.kind === "triage";
    const maxAsks = project.settings.asks;
    const asksUsed = latest.turns.filter((t) => t.key.includes("/ask/")).length;
    if (incomplete && latest.stopRequestedAt === undefined && asksUsed < maxAsks && sessions.sendTriage) {
      if (pauseAll) return { done: false, phase: "已暂停，等待自动追问" };
      const attemptKey = latest.turns[0]!.key;
      await sessions.sendTriage(latest.id, `${attemptKey}/ask/${asksUsed + 1}`, triageFormatPrompt(pending.map((m) => m.issue), !!mark.others?.length));
      this.say(project, mark.issue, `未按格式给出分诊结论，第 ${asksUsed + 1}/${maxAsks} 次自动追问`);
      return { done: false, phase: `自动追问第 ${asksUsed + 1} 次` };
    }

    const why = latest.stopRequestedAt !== undefined
      ? "分诊超时无动静，已停止。"
      : incomplete
        ? `自动追问 ${asksUsed} 次后仍未按格式给出分诊结论。`
        : "分诊会话异常中断。";
    return this.retryOrFail(project, ctx, item, pending, onFallback, mainSessions.length, fallbackSessions.length, why, turn?.report, pauseAll);
  }

  private async retryOrFail(
    project: TriageProject,
    ctx: TriageContext,
    item: LocalTriage,
    pending: PendingMember[],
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
      await this.launchAttempt(project, item.mark, pending, "main", mainCount, agentOf(triage.agent), triage.prompt);
      this.say(project, item.mark.issue, `${why} 第 ${mainCount}/${settings.retries} 次新开会话重试`);
      return { done: false, phase: `分诊重试第 ${mainCount} 次` };
    }

    const fallback = triage.fallback ? agentOf(triage.fallback) : undefined;
    if (!onFallback && fallback && item.clean) {
      await this.launchAttempt(project, item.mark, pending, "fallback", 0, fallback, triage.fallback?.prompt ?? triage.prompt, "failed");
      this.say(project, item.mark.issue, `主模型分诊失败，切换到备用模型 ${fallback.model}`);
      return { done: false, phase: "主模型失败，已切备用模型" };
    }

    if (onFallback && fallback && fallbackCount < maxAttempts && item.clean) {
      await this.launchAttempt(project, item.mark, pending, "fallback", fallbackCount, fallback, triage.fallback?.prompt ?? triage.prompt, "failed");
      this.say(project, item.mark.issue, `备用模型分诊重试第 ${fallbackCount}/${settings.retries} 次`);
      return { done: false, phase: `备用模型重试第 ${fallbackCount} 次` };
    }

    return { done: await this.fail(project, ctx, item, pending, why, report) };
  }

  private async launchAttempt(
    project: TriageProject,
    mark: TriageMark,
    pending: PendingMember[],
    track: "main" | "fallback",
    attempt: number,
    agent: Agent,
    template: string | undefined,
    fallbackReason?: "quota" | "failed",
  ): Promise<void> {
    const key = `${baseKeyOf(mark)}/${track}/${attempt}`;
    const issues = pending.map((m) => m.issue);
    const text = triagePrompt({ repo: project.repo, issues, batch: !!mark.others?.length, trunk: project.trunk, cli: project.forge.words.cli }, template);
    const title = issues.length === 1 ? `分诊 #${issues[0]}` : `分诊 ${issues.length} 张 · #${issues[0]} 等`;
    await project.sessions.startTriage!(mark, branchOf(mark.issue, mark.triggerAt), {
      key,
      agent,
      title: `${title}${track === "fallback" ? "（备用）" : attempt > 0 ? `（重试 ${attempt}）` : ""}`,
      text,
      ...(fallbackReason && { fallbackReason }),
    });
  }

  private async conclude(
    project: TriageProject,
    ctx: TriageContext,
    mark: TriageMember,
    decision: TriageDecision,
    severity: TriageSeverity,
    report: string,
    used: Map<Time, number>,
  ): Promise<void> {
    const { forge, triage } = project;
    const now = this.o.now();
    const dayStart = dayStartAt(now, triage.timezone);
    let dailyUsed = used.get(dayStart) ?? 0;
    if (resolveTriageOutcome(decision, severity, triage, dailyUsed).autoQueued) {
      dailyUsed = Math.max(dailyUsed, await forge.triageDailyCount?.(dayStart) ?? 0);
    }
    if (!(await this.pending(project, ctx, [mark])).length) return;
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
    used.set(dayStart, dailyUsed + Number(resolved.autoQueued));
    await this.finish(forge, mark, resolved.targetLabel, true);
    this.say(project, mark.issue, `分诊完成：${resolved.targetLabel}（${severity}）`);
  }

  private async finish(forge: Forge, mark: TriageMember, target: ResolvedTriage["targetLabel"], valid: boolean): Promise<void> {
    await forge.label(mark.issue, valid ? [target, "auto:bug-triaged"] : [target], ["auto:bug-triaging", "auto:quota"]);
    await this.dropClaims(forge, mark.issue, mark.triggerAt);
  }

  private async fail(project: TriageProject, ctx: TriageContext, item: LocalTriage, pending: PendingMember[], reason: string, report?: string): Promise<true> {
    const { forge, sessions } = project;
    for (const mark of pending) {
      if (!(await this.pending(project, ctx, [mark])).length) continue;
      const record: TriageRecord = {
        decision: "ask",
        severity: "low",
        triggerAt: mark.triggerAt,
        at: this.o.now(),
        machine: ctx.machine.id,
        name: ctx.machine.name,
      };
      await forge.triageResult!(mark.issue, record, triageFailedText({ reason, machine: ctx.machine.name, ...(!item.mark.others?.length && report && { report }) }));
      await this.finish(forge, mark, "auto:bug-pending", false);
      this.say(project, mark.issue, `分诊失败已转待拍板：${reason}`);
    }
    await sessions.settleTriage!(item, { keep: true });
    return true;
  }

  private async setQuota(forge: Forge, members: PendingMember[], quota: boolean): Promise<void> {
    for (const m of members) {
      if (!!m.quota !== quota) await forge.label(m.issue, quota ? ["auto:quota"] : [], quota ? [] : ["auto:quota"]);
    }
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
