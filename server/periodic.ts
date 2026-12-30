/** 定时任务：到点抢、开会话、记结果。每个任务的事实都在它的记录 Issue 和本机的 Paseo 里。 */
import type { JobCard } from "../shared/board.ts";
import { fillJob, jobRules, latestSlot, nextSlot, type Schedule } from "../shared/jobs.ts";
import type { Job, PauseMode } from "../shared/settings.ts";
import type { Forge, RunClaim } from "./forge/forge.ts";
import { marker, readMarker } from "./forge/markers.ts";
import type { Agent, FlowSettings, Time } from "./model.ts";
import { resultPrompt, retryRunPrompt } from "./prompts.ts";
import { QUOTA_RESUME_BUFFER } from "./sessions/quota.ts";
import type { LocalRun, Sessions } from "./sessions/sessions.ts";

export type RunStatus = "running" | "quota" | "ok" | "failed" | "skipped";

export interface Run {
  slot: Time;
  status: RunStatus;
  machine: string;
  /** 机器名，只用来显示 */
  by: string;
  startedAt: Time;
  endedAt?: Time;
  report?: string;
}

/** 记录 Issue 里存的 */
export interface JobRecord {
  /** 上次正常跑完时检查的提交，和那次的开始时间 */
  last?: { head: string; at: Time };
  /** 新的在前 */
  runs: Run[];
}

export interface PeriodicProject {
  repo: string;
  trunk: string;
  dryRun: boolean;
  jobs: Job[];
  /** 本机参不参与 */
  joinJobs: boolean;
  settings?: Pick<FlowSettings, "retries" | "asks">;
  forge: Forge;
  sessions: Sessions;
}

export interface PeriodicContext {
  machine: { id: string; name: string };
  /** 本机暂停状态：drain/all 不启动新的，all 同时暂停进行中的自动续跑和追问 */
  pause: PauseMode;
}

const KEEP_RUNS = 10;
const REPORT_LIMIT = 1500;
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** 要求停下这么久还在跑，就不等了 */
const STUCK = 10 * MINUTE;
const STATUS: Record<RunStatus, string> = { running: "正在跑", quota: "模型额度用完，等会话继续", ok: "完成", failed: "失败", skipped: "没有新提交，跳过" };

// ---- 记录 Issue 的正文 ----

export function renderRecord(job: { id: string; name: string }, record: JobRecord): string {
  const time = (at: Time) => `${new Date(at).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  const runs = record.runs.map((r) => {
    const line = `**${time(r.slot)}** · ${STATUS[r.status]} · 机器 ${r.by}${r.endedAt ? ` · 用了 ${Math.max(1, Math.round((r.endedAt - r.startedAt) / MINUTE))} 分钟` : ""}`;
    return r.report ? `<details><summary>${line.replaceAll("**", "")}</summary>\n\n${r.report}\n\n</details>` : line;
  });
  // 数据放在说明前面：说明里引用了一样的标记也不会认错
  return `${marker("job", { id: job.id })}
${marker("run", record)}
Foreman 定时任务“${job.name}”的运行记录，由程序更新，不要编辑。任务在 Paseo 的 Foreman 设置页里改，关闭这张 Issue 不影响运行。

上次检查到：${record.last ? `\`${record.last.head}\`（${time(record.last.at)}）` : "还没有正常跑完过"}

${runs.join("\n\n") || "还没有运行过。"}
`;
}

export function parseRecord(body: string): JobRecord {
  if (readMarker(body, "job") === undefined) throw new Error("这张 Issue 不是定时任务的记录 Issue");
  const record = readMarker<JobRecord>(body, "run");
  if (!record) throw new Error("记录 Issue 的正文被改坏了，读不出运行记录");
  return record;
}

/** 记下一次运行；同一次再写就是更新 */
export function withRun(record: JobRecord, run: Run, head?: string): JobRecord {
  const others = record.runs
    .filter((r) => r.slot !== run.slot)
    .map((r): Run => (r.slot < run.slot && !ended(r) ? { ...r, status: "failed", endedAt: run.startedAt, report: "机器离线，或会话丢失，没有跑完。" } : r));
  const last = run.status === "ok" && head !== undefined && run.startedAt >= (record.last?.at ?? 0) ? { head, at: run.startedAt } : record.last;
  return { ...(last && { last }), runs: [...others, run].sort((a, b) => b.slot - a.slot).slice(0, KEEP_RUNS) };
}

const ended = (r: Run) => r.status !== "running" && r.status !== "quota";
const winnerOf = (claims: RunClaim[], slot: Time) => claims.filter((c) => c.slot === slot).sort((a, b) => a.id - b.id)[0];
const clip = (text: string) => (text.length > REPORT_LIMIT ? `${text.slice(0, REPORT_LIMIT)}…\n\n（太长，后面的在会话里看）` : text);

// ---- 保存设置时 ----

/** 程序负责的两项：没有记录 Issue 的建一个；刚启用或刚改时间的，之前的时间点不补跑 */
export async function completeJobs(jobs: Job[], before: Job[], createIssue: ((job: Job) => Promise<number>) | undefined, now: Time): Promise<Job[]> {
  const result: Job[] = [];
  for (const { issue: _issue, ...job } of jobs) {
    const old = before.find((j) => j.id === job.id);
    const issue = old?.issue ?? (await createIssue?.({ ...job }));
    const restarted = (issue !== undefined && old?.issue === undefined) || (job.enabled && (!old?.enabled || scheduleKey(old) !== scheduleKey(job)));
    result.push({ ...job, since: restarted ? now : (old?.since ?? now), ...(issue !== undefined && { issue }) });
  }
  return result;
}

const scheduleKey = ({ days, time, timezone }: Schedule) => JSON.stringify([[...days].sort(), time, timezone]);

export const createRecordIssue = (forge: Forge) => (job: Job) => forge.createIssue(`Foreman 定时任务：${job.name}`, renderRecord(job, { runs: [] }));

// ---- 每一轮 ----

interface SeenJob {
  record: JobRecord;
  active: boolean;
  workspaceId?: string;
  sessionId?: string;
  phase?: string;
}

export class Periodic {
  private readonly o: { log(message: string): void; wait(): Promise<void>; now(): Time };
  /** 已经有结果的那一次，不用再看 */
  private readonly settled = new Map<string, Time>();
  private readonly seen = new Map<string, SeenJob>();
  private readonly errors = new Map<string, { message: string; at: Time }>();
  /** 正在由 runNow 启动的任务，防止并发 round() 误判为“建完工作区就崩溃”而重复启动第二个会话 */
  private readonly launching = new Set<string>();

  constructor(options: { log(message: string): void; wait(): Promise<void>; now(): Time }) {
    this.o = options;
  }

  async round(project: PeriodicProject, ctx: PeriodicContext): Promise<void> {
    const { sessions, dryRun, jobs } = project;
    if (dryRun) return this.rehearse(project);
    const errored = new Set<string>();
    const phases = new Map<string, string>();
    // 没有任务时也要看：刚删掉的任务可能还在跑
    const runs = await sessions.runs();
    const open: LocalRun[] = [];
    for (const run of runs) {
      if (this.launching.has(`${project.repo}/${run.mark.job}`)) {
        open.push(run);
        phases.set(run.mark.job, "正在启动会话");
        continue;
      }
      const outcome = await this.guard(project, { id: run.mark.job, name: run.mark.name }, errored, () => this.follow(project, ctx, run));
      if (!outcome?.done) {
        open.push(run);
        if (outcome?.phase) phases.set(run.mark.job, outcome.phase);
      }
    }
    let failedRuns = (await sessions.failedRuns?.()) ?? {};
    for (const job of jobs) {
      const own = open.filter((r) => r.mark.job === job.id);
      const started = this.launching.has(keyOf(project, job))
        ? false
        : await this.guard(project, job, errored, () => this.begin(project, ctx, job, own));
      let active = own[0];
      if (started) {
        active = (await sessions.runs()).find((r) => r.mark.job === job.id);
        failedRuns = (await sessions.failedRuns?.()) ?? {};
      }
      await this.guard(project, job, errored, () => this.look(project, job, active, failedRuns[job.id], phases.get(job.id)));
      const key = keyOf(project, job);
      if (!errored.has(key)) this.errors.delete(key);
    }
  }

  /** 人在面板上点“立即跑一次” */
  async runNow(project: PeriodicProject, ctx: PeriodicContext, id: string): Promise<void> {
    const job = project.jobs.find((j) => j.id === id);
    if (!job) throw new Error("没有这个任务，可能刚被删掉");
    if (project.dryRun) throw new Error(`${project.repo} 是只读试跑，不能操作`);
    if (job.issue === undefined) throw new Error("还没有记录 Issue，到设置页保存一次");
    const key = keyOf(project, job);
    if (this.launching.has(key)) throw new Error("正在启动中，请稍候");
    // 在任何 await 之前同步占位，杜绝双击 runNow() 或与 begin() 的 TOCTOU 竞态
    this.launching.add(key);
    try {
      if ((await project.sessions.runs()).some((r) => r.mark.job === id)) throw new Error("上一次还没跑完");
      const slot = this.o.now();
      await project.forge.claimRun(job.issue, ctx.machine, slot, claimText(ctx, slot));
      await this.launch(project, ctx, job, slot, parseRecord(await project.forge.issueBody(job.issue)), true);
      const [run] = (await project.sessions.runs()).filter((r) => r.mark.job === id);
      const failedRuns = (await project.sessions.failedRuns?.()) ?? {};
      await this.look(project, job, run, failedRuns[job.id]);
      this.errors.delete(key);
    } catch (error) {
      this.errors.set(key, { message: error instanceof Error ? error.message : String(error), at: this.o.now() });
      throw error;
    } finally {
      this.launching.delete(key);
    }
  }

  cards(projects: PeriodicProject[], now: Time): JobCard[] {
    return projects.flatMap((p) => p.jobs.map((job): JobCard => {
      const key = keyOf(p, job);
      const seen = this.seen.get(key);
      const error = this.errors.get(key);
      const last = seen?.record.runs[0];
      const next = job.enabled ? nextSlot(job, now) : undefined;
      return {
        repo: p.repo, id: job.id, name: job.name, enabled: job.enabled, model: job.model, days: job.days, time: job.time, timezone: job.timezone,
        canRun: !p.dryRun && job.issue !== undefined && !seen?.active && !this.launching.has(key),
        ...(job.issue !== undefined && { issue: job.issue }),
        ...(next !== undefined && { next }),
        ...(last && {
          last: {
            status: last.status,
            text: STATUS[last.status],
            by: last.by,
            at: last.endedAt ?? last.startedAt,
            startedAt: last.startedAt,
            ...(last.report && { report: last.report }),
          },
        }),
        ...(seen?.phase && { phase: seen.phase }),
        ...(error && { error }),
        ...(seen?.workspaceId && { workspaceId: seen.workspaceId }),
        ...(seen?.sessionId && { sessionId: seen.sessionId }),
      };
    }));
  }

  private async look(
    project: PeriodicProject,
    job: Job,
    active?: LocalRun,
    kept?: { slot: Time; workspaceId: string; sessionId?: string },
    phaseOverride?: string,
  ): Promise<void> {
    if (job.issue === undefined) return;
    const record = parseRecord(await project.forge.issueBody(job.issue));
    const last = record.runs[0];
    const phase = phaseOverride ?? (active ? phaseOf(active) : undefined);
    const workspaceId = active?.workspaceId ?? (last?.status === "failed" ? kept?.workspaceId : undefined);
    const sessionId = active?.session?.id ?? (last?.status === "failed" ? kept?.sessionId : undefined);
    this.seen.set(keyOf(project, job), {
      record,
      active: active !== undefined,
      ...(workspaceId && { workspaceId }),
      ...(sessionId && { sessionId }),
      ...(phase && { phase }),
    });
  }

  private rehearse(project: PeriodicProject): void {
    for (const job of project.jobs) {
      const slot = this.due(project, job);
      if (slot === undefined) continue;
      this.settled.set(keyOf(project, job), slot);
      this.o.log(`[只读] ${project.repo} 定时任务“${job.name}”到点了，启用后会运行`);
    }
  }

  /** 到点了、还没有结果的那一次 */
  private due(project: PeriodicProject, job: Job): Time | undefined {
    if (!job.enabled) return undefined;
    const slot = latestSlot(job, this.o.now());
    return slot !== undefined && slot > job.since && slot > (this.settled.get(keyOf(project, job)) ?? 0) ? slot : undefined;
  }

  private async begin(project: PeriodicProject, ctx: PeriodicContext, job: Job, own: LocalRun[]): Promise<boolean> {
    const { forge, joinJobs } = project;
    const { issue } = job;
    const slot = this.due(project, job);
    const key = keyOf(project, job);
    if (slot === undefined || issue === undefined || ctx.pause !== "off" || !joinJobs || this.launching.has(key)) return false;
    const settle = () => { this.settled.set(key, slot); return false; };
    this.launching.add(key);
    try {
      // 等额度的不再等，换成新的一次；还在跑的等它跑完
      for (const run of own) {
        if (run.session?.state !== "quota") return false;
        await this.finish(project, ctx, run, "failed", "模型额度用完，到下一次运行时还没继续。");
        own.splice(own.indexOf(run), 1);
      }

      let { claims, record } = await this.state(forge, issue);
      if (!record.runs.some((r) => r.slot === slot) && !winnerOf(claims, slot)) {
        await forge.claimRun(issue, ctx.machine, slot, claimText(ctx, slot));
        await this.o.wait();
        ({ claims, record } = await this.state(forge, issue));
      }
      const mine = claims.filter((c) => c.slot === slot && c.machine === ctx.machine.id).map((c) => c.id);
      const known = record.runs.find((r) => r.slot === slot);
      if (known) {
        // 会话开过，本机却找不到了：工作区被人归档或删掉
        if (!ended(known) && known.machine === ctx.machine.id) {
          await this.write(forge, job, issue, { ...known, status: "failed", endedAt: this.o.now(), report: "工作区不见了，没有结果。" });
        }
        await forge.dropRunClaims(mine);
        return settle();
      }
      if (winnerOf(claims, slot)?.machine !== ctx.machine.id) {
        await forge.dropRunClaims(mine);
        return settle();
      }
      await this.launch(project, ctx, job, slot, record, false);
      return true;
    } finally {
      this.launching.delete(key);
    }
  }

  /** 先读认领再读正文：获胜者先写正文再删认领，这样读不会两头落空 */
  private async state(forge: Forge, issue: number): Promise<{ claims: RunClaim[]; record: JobRecord }> {
    const claims = await forge.runClaims(issue);
    return { claims, record: parseRecord(await forge.issueBody(issue)) };
  }

  private async launch(project: PeriodicProject, { machine }: PeriodicContext, job: Job, slot: Time, record: JobRecord, manual: boolean): Promise<void> {
    const { forge, sessions, repo, trunk } = project;
    const issue = job.issue!;
    const head = await sessions.trunkHead();
    const now = this.o.now();
    const run: Run = { slot, status: "running", machine: machine.id, by: machine.name, startedAt: now };
    if (job.skipUnchanged && !manual && record.last?.head === head) {
      await this.write(forge, job, issue, { ...run, status: "skipped", endedAt: now });
      await this.dropClaims(forge, issue, slot);
      this.settled.set(keyOf(project, job), slot);
      return this.say(project, job.name, "没有新提交，跳过");
    }
    const branch = `auto/${job.id}-${new Date(slot).toISOString().slice(0, 16).replace(/\D/g, "")}`;
    const { last } = record;
    const text = `${fillJob(job.prompt, {
      repo, trunk, head, branch,
      since: new Date(last?.at ?? now - 7 * DAY).toISOString(),
      changes: !last ? "这是第一次运行，没有上次的提交可以对比，看最近 7 天的提交。" : last.head === head ? "上次之后没有新提交。" : `上次之后的新提交是 \`git log ${last.head}..${head}\`。`,
    })}\n\n${jobRules({ branch, head, trunk })}`;
    this.say(project, job.name, `开始运行（${job.model}）`);
    await sessions.startRun({ job: job.id, name: job.name, issue, slot, head, timeout: job.timeoutMinutes * MINUTE }, branch, { agent: agentOf(job), title: `${job.name} ${localTime(slot, job.timezone)}`, text });
    await this.write(forge, job, issue, run);
  }

  /** 跟进一次运行。done 为 true 表示已经收尾 */
  private async follow(project: PeriodicProject, ctx: PeriodicContext, run: LocalRun): Promise<{ done: boolean; phase?: string }> {
    const { forge, sessions } = project;
    const { mark, session } = run;
    const now = this.o.now();
    if (!session) {
      // 建好工作区就崩溃了，接着开；编号固定，不会重复
      const job = project.jobs.find((j) => j.id === mark.job);
      if (!job) return { done: await this.finish(project, ctx, run, "failed", "会话没开起来，任务已经删掉。") };
      const key = keyOf(project, job);
      if (this.launching.has(key)) return { done: false, phase: "正在启动会话" };
      this.launching.add(key);
      try {
        await this.launch(project, ctx, job, mark.slot, parseRecord(await forge.issueBody(mark.issue)), true);
      } finally {
        this.launching.delete(key);
      }
      return { done: false, phase: "正在启动会话" };
    }
    if (session.state === "quota") {
      await this.update(forge, ctx, run, "quota");
      if (ctx.pause !== "all" && session.quotaUntil !== undefined && now >= session.quotaUntil + QUOTA_RESUME_BUFFER) {
        await sessions.resume(session.id);
        this.say(project, mark.name, "额度恢复时间已到，发送继续");
      }
      return { done: false };
    }
    if (session.state !== "ended") {
      const { stopRequestedAt } = session;
      if (stopRequestedAt !== undefined && now - stopRequestedAt > STUCK) return { done: await this.finish(project, ctx, { ...run, clean: false }, "failed", "会话卡死，而且停不掉，请在 Paseo 里手动停掉。") };
      if (stopRequestedAt === undefined && now - session.lastActivityAt > mark.timeout) {
        this.say(project, mark.name, "太久没有动静，停掉");
        await sessions.stop(session.id);
        return { done: false };
      }
      await this.update(forge, ctx, run, "running");
      return { done: false };
    }
    const turn = session.turns.at(-1);
    const kind = turn?.outcome?.kind;
    if (kind === "finished" || kind === "declined") {
      return { done: await this.finish(project, ctx, run, "ok", turn?.report ?? "") };
    }
    const baseKey = `job:${mark.job}/${mark.slot}`;
    const asksUsed = session.turns.filter((t) => t.key.startsWith(`${baseKey}/ask/`)).length;
    const retriesUsed = session.turns.filter((t) => t.key.startsWith(`${baseKey}/retry/`)).length;
    const maxAsks = project.settings?.asks ?? 3;
    const maxRetries = project.settings?.retries ?? 1;
    if (session.stopRequestedAt === undefined && sessions.sendRun) {
      if (kind === "malformed" && asksUsed < maxAsks) {
        if (ctx.pause === "all") return { done: false, phase: "本机已暂停，等待自动追问" };
        await sessions.sendRun(session.id, `${baseKey}/ask/${asksUsed + 1}`, resultPrompt());
        this.say(project, mark.name, `没有按格式给出结果，第 ${asksUsed + 1}/${maxAsks} 次自动追问`);
        return { done: false, phase: `自动追问第 ${asksUsed + 1} 次` };
      }
      if (kind === "crashed" && retriesUsed < maxRetries) {
        if (ctx.pause === "all") return { done: false, phase: "本机已暂停，等待自动续跑" };
        await sessions.sendRun(session.id, `${baseKey}/retry/${retriesUsed + 1}`, retryRunPrompt());
        this.say(project, mark.name, `异常中断，第 ${retriesUsed + 1}/${maxRetries} 次自动续跑`);
        return { done: false, phase: `自动续跑第 ${retriesUsed + 1} 次` };
      }
    }
    const why = session.stopRequestedAt !== undefined
      ? "太久没有动静，程序把会话停掉了。"
      : kind === "question"
        ? undefined
        : kind === "malformed"
          ? asksUsed > 0 ? `自动追问 ${asksUsed} 次后仍未按格式给出结果。` : "会话结束但未按格式给出结果。"
          : retriesUsed > 0 ? `会话异常中断，自动续跑 ${retriesUsed} 次后仍未完成。` : "会话中途崩溃。";
    return { done: await this.finish(project, ctx, run, "failed", [why, turn?.report].filter(Boolean).join("\n\n")) };
  }

  /** 状态变了才写 */
  private async update(forge: Forge, { machine }: PeriodicContext, { mark, session }: LocalRun, status: "running" | "quota"): Promise<void> {
    const known = parseRecord(await forge.issueBody(mark.issue)).runs.find((r) => r.slot === mark.slot);
    if (known?.status === status) return;
    await this.write(forge, { id: mark.job, name: mark.name }, mark.issue, { slot: mark.slot, status, machine: machine.id, by: machine.name, startedAt: known?.startedAt ?? session!.startedAt });
    await forge.label(mark.issue, status === "quota" ? ["auto:quota"] : [], status === "quota" ? [] : ["auto:quota"]);
  }

  /** 先写结果再删认领，最后归档或保留；中途崩溃时重来一遍结果一样 */
  private async finish(project: PeriodicProject, { machine }: PeriodicContext, run: LocalRun, status: "ok" | "failed", report: string): Promise<true> {
    const { forge, sessions } = project;
    const { mark, session, clean } = run;
    const text = [clip(report), !clean && "工作区里有没推送的内容，或会话没停下，没有归档，请处理。"].filter(Boolean).join("\n\n");
    const startedAt = session?.startedAt ?? mark.slot;
    const now = this.o.now();
    await this.write(forge, { id: mark.job, name: mark.name }, mark.issue, {
      slot: mark.slot, status, machine: machine.id, by: machine.name, startedAt, endedAt: Math.max(startedAt, session?.state === "ended" ? session.lastActivityAt : now), ...(text && { report: text }),
    }, mark.head);
    await forge.label(mark.issue, status === "failed" ? ["auto:failed"] : [], status === "failed" ? ["auto:quota"] : ["auto:quota", "auto:failed"]);
    await this.dropClaims(forge, mark.issue, mark.slot);
    await sessions.settleRun(run, { keep: status === "failed" });
    this.say(project, mark.name, status === "ok" ? "跑完了" : `失败：${report.split("\n")[0]}`);
    return true;
  }

  private async write(forge: Forge, job: { id: string; name: string }, issue: number, run: Run, head?: string): Promise<void> {
    const before = parseRecord(await forge.issueBody(issue));
    await forge.setIssueBody(issue, renderRecord(job, withRun(before, run, head)));
  }

  /** 连同更早的一起删：那些是中途离线的机器留下的 */
  private async dropClaims(forge: Forge, issue: number, slot: Time): Promise<void> {
    await forge.dropRunClaims((await forge.runClaims(issue)).filter((c) => c.slot <= slot).map((c) => c.id));
  }

  private async guard<T>(project: PeriodicProject, job: { id: string; name: string }, errored: Set<string>, work: () => Promise<T>): Promise<T | undefined> {
    const key = keyOf(project, job);
    try {
      return await work();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      errored.add(key);
      this.errors.set(key, { message, at: this.o.now() });
      this.say(project, job.name, `出错，下一轮再试：${message}`);
      return undefined;
    }
  }

  private say(project: PeriodicProject, name: string, message: string): void {
    this.o.log(`${project.repo} 定时任务“${name}” ${message}`);
  }
}

const keyOf = (project: PeriodicProject, job: { id: string }) => `${project.repo}/${job.id}`;
const phaseOf = ({ mark, session }: LocalRun): string | undefined => {
  if (!session) return "正在启动会话";
  const baseKey = `job:${mark.job}/${mark.slot}`;
  const last = session.turns.at(-1)?.key;
  if (last?.startsWith(`${baseKey}/retry/`)) return `自动续跑第 ${last.slice(baseKey.length + 7)} 次`;
  if (last?.startsWith(`${baseKey}/ask/`)) return `自动追问第 ${last.slice(baseKey.length + 5)} 次`;
  return undefined;
};
const localTime = (at: Time, timeZone: string) => new Intl.DateTimeFormat("zh-CN", { timeZone, month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(at);
const claimText = ({ machine }: PeriodicContext, slot: Time) => `由机器 ${machine.name} 运行 ${new Date(slot).toISOString()} 这一次。`;
/** 在 Paseo 里一个提供方就是一个账号 */
const agentOf = ({ model, thinking, mode }: Job): Agent => ({ model, account: model.split("/")[0]!, ...(thinking && { thinking }), ...(mode && { mode }) });
