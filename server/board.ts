/** 把一张单的事实写成面板上的一张卡片。只描述，不决定下一步。 */
import type { Card, Command, TicketEvent } from "../shared/board.ts";
import { continueLabel, HUMAN_QUIET, lastWriter, reviewersLeft, stageOf, waitingToContinueSince } from "./flow.ts";
import type { Snapshot } from "./forge/forge.ts";
import { fixName, STOP } from "./forge/texts.ts";
import { eventsOf, lastReport, stagesOf } from "./history.ts";
import { progressOf, type Rework } from "./journal.ts";
import { QUOTA_RESUME_BUFFER, type FlowSettings, type Label, type Session, type Task, type Time } from "./model.ts";
import { currentClaim, currentPr, dependencyState, releaseRequestedAt, waitingFor } from "./ownership.ts";
import { autoQueuedSeverity, newTaskRank } from "./scheduler.ts";
import type { Observed } from "./sessions/sessions.ts";
import type { ActiveTriageView } from "./triage.ts";

export interface CardInput {
  project: { repo: string; settings: FlowSettings; dryRun: boolean };
  snapshot: Snapshot;
  observed: Observed;
  /** 只读试跑时，启用后会做什么 */
  intent?: string;
  /** 本机正在分诊的会话信息 */
  activeTriage?: ActiveTriageView;
}

const SEVERITY_TEXT = { p0: "P0", p1: "P1", p2: "P2", low: "Low" } as const;

function bugOf(task: Task): Card["bug"] {
  const labels = task.issue?.labels;
  const last = task.triage?.at(-1);
  const isBug = Boolean(
    last ||
    labels?.["auto:qa"] !== undefined ||
    labels?.["auto:bug"] !== undefined ||
    labels?.["auto:bug-triaged"] !== undefined ||
    labels?.["auto:bug-triaging"] !== undefined ||
    labels?.["auto:bug-pending"] !== undefined ||
    labels?.["auto:bug-skipped"] !== undefined,
  );
  if (!isBug) return undefined;
  const auto = autoQueuedSeverity(task) !== undefined;
  return {
    ...(last?.severity && { severity: last.severity }),
    ...(auto && { auto: true }),
  };
}

export function cardOf(
  { project, snapshot, observed, intent, activeTriage }: CardInput,
  ctx: { machine: string; machineName?: string; now: Time; paused: boolean; draining?: "machine" | "project"; taskPaused?: boolean },
): Card | undefined {
  const { task, title, url, prUrl } = snapshot;
  const triageCard = triageCardOf({ project, snapshot, activeTriage }, ctx);
  if (triageCard) return triageCard;
  const place = placeOf(task, project.settings, observed.local.sessions);
  if (!place) return undefined;
  const claim = currentClaim(task);
  const pr = currentPr(task);
  const mine = claim?.machine === ctx.machine;
  const owned = claim && waitingFor(task) === undefined;
  const { sessions } = observed.local;
  const info = (s: Session) => observed.view?.sessions[s.id] ?? { title: "会话", model: "" };
  const target = lastWriter(sessions);
  const report = place.column === "attention" && mine ? lastReport(observed.local) : undefined;
  const writers = sessions.filter((s) => s.role === "writer");
  const quota = mine && !project.dryRun && place.column === "working" && !ctx.taskPaused && sessions.some((s) => s.state === "quota" && s.turns.length > 0);
  const queuedSeverity = place.column === "queued" ? autoQueuedSeverity(task) : undefined;
  const lastTriage = task.triage?.at(-1);
  const bug = bugOf(task);
  return {
    repo: project.repo,
    ref: task.ref,
    number: Number(task.ref.split(":")[1]),
    title,
    url,
    ...(pr && prUrl && { pr: { number: pr.number, url: prUrl } }),
    ...place,
    ...(report !== undefined && { report }),
    stages: stagesOf(task, project.settings),
    events: eventsOf(task, sessions, observed.view?.sessions ?? {}, { canResumeQuota: quota }),
    hints: hintsOf(task, sessions, { ...ctx, column: place.column }),
    ...(intent && { plan: intent }),
    models: mine ? [...new Set(sessions.filter((s) => s.state === "running").map((s) => info(s).model).filter(Boolean))] : [],
    ...(owned && { machine: { name: claim.name ?? claim.machine.slice(0, 8), mine } }),
    ...(mine && observed.view && { workspaceId: observed.view.workspaceId }),
    ...(ctx.taskPaused && place.column === "working" && { paused: true }),
    ...(quota && { quota: true }),
    writers: mine && !project.dryRun && project.settings.rework.enabled && writers.length > 1
      ? writers.map((s) => ({ id: s.id, ...info(s), current: s === target }))
      : [],
    commands: project.dryRun ? [] : commandsOf(task),
    ...(bug && { bug }),
    ...(place.column === "queued" && (queuedSeverity !== undefined || lastTriage?.report) && {
      triage: {
        state: "queued" as const,
        ...(queuedSeverity !== undefined ? { severity: queuedSeverity, decision: "queue" as const } : lastTriage ? { severity: lastTriage.severity, decision: lastTriage.decision } : {}),
        ...(lastTriage?.report && { report: lastTriage.report }),
      },
    }),
  };
}

/** 尚未进入开发认领、处于 Bug 自动分诊状态的单子卡片 */
function triageCardOf(
  { project, snapshot, activeTriage }: Pick<CardInput, "project" | "snapshot" | "activeTriage">,
  ctx: { machine: string; machineName?: string; now: Time; paused: boolean },
): Card | undefined {
  const { task, title, url } = snapshot;
  const { issue } = task;
  if (!issue?.open || currentClaim(task) || waitingFor(task)) return undefined;
  const { labels } = issue;
  const last = task.triage?.at(-1);
  const number = Number(task.ref.split(":")[1]);
  const bug = bugOf(task);

  if (labels["auto:bug-triaging"] !== undefined) {
    const since = labels["auto:bug-triaging"];
    const mine = activeTriage !== undefined;
    const quota = mine && !project.dryRun && activeTriage.quota;
    const hints: string[] = [];
    if (labels["auto:quota"] !== undefined || quota) {
      if (activeTriage?.quotaUntil !== undefined) {
        const hhmm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(activeTriage.quotaUntil + QUOTA_RESUME_BUFFER);
        hints.push(`模型额度用完，预计 ${hhmm} 自动续跑`);
      } else {
        hints.push("模型额度用完，等会话继续");
      }
    }
    if (ctx.paused) hints.push("已暂停");
    const events: TicketEvent[] = [{
      kind: quota ? "ask" : "running",
      title: "Bug 自动分诊",
      text: activeTriage?.phase ?? (mine ? "正在只读核查代码与复现证据" : "正在由其他机器分诊"),
      at: since,
      ...(activeTriage?.sessionId && { session: activeTriage.sessionId }),
      ...(quota && activeTriage?.sessionId && { quotaResume: true }),
    }];
    return {
      repo: project.repo,
      ref: task.ref,
      number,
      title,
      url,
      column: "working",
      step: activeTriage?.phase ?? "Bug 自动分诊中",
      since,
      stages: [
        { state: "now", note: "分诊中" },
        { state: "todo", note: "" },
        { state: "todo", note: "" },
        { state: "todo", note: "" },
      ],
      events,
      hints,
      models: activeTriage?.model ? [activeTriage.model] : [],
      ...(mine && { machine: { name: ctx.machineName ?? "本机", mine: true } }),
      ...(activeTriage && { workspaceId: activeTriage.workspaceId }),
      ...(quota && { quota: true }),
      writers: [],
      commands: project.dryRun ? [] : commandsOf(task),
      ...(bug && { bug }),
      triage: { state: "triaging" },
    };
  }

  if (labels["auto:bug-pending"] !== undefined) {
    const since = last?.at ?? labels["auto:bug-pending"];
    const sev = last ? SEVERITY_TEXT[last.severity] : undefined;
    const reason = last?.downgraded === "suggest"
      ? "仅建议模式"
      : last?.downgraded === "daily_limit"
        ? "今日自动放行上限已满"
        : last?.severity === "p2"
          ? "体验 / P2 问题"
          : undefined;
    const step = ["待分诊拍板", [sev, reason].filter(Boolean).join(" · ")].filter(Boolean).join("：");
    return {
      repo: project.repo,
      ref: task.ref,
      number,
      title,
      url,
      column: "attention",
      step,
      todo: "确认是否进入开发队列修复，或标记跳过不修",
      ...(last?.report && { report: last.report }),
      since,
      stages: [
        { state: "stopped", note: "待拍板" },
        { state: "todo", note: "" },
        { state: "todo", note: "" },
        { state: "todo", note: "" },
      ],
      events: last ? [{
        kind: "ask",
        title: `Bug 自动分诊${sev ? ` · ${sev}` : ""}`,
        text: reason ?? "待人工决定是否修复",
        at: last.at,
        ...(last.report && { report: last.report }),
      }] : [],
      hints: [],
      models: [],
      writers: [],
      commands: project.dryRun ? [] : commandsOf(task),
      ...(bug && { bug }),
      triage: {
        state: "pending",
        ...(last && { severity: last.severity, decision: last.decision }),
        ...(reason && { reason }),
        ...(last?.report && { report: last.report }),
      },
    };
  }

  if (labels["auto:bug-skipped"] !== undefined) {
    const since = last?.at ?? labels["auto:bug-skipped"];
    const sev = last ? SEVERITY_TEXT[last.severity] : undefined;
    return {
      repo: project.repo,
      ref: task.ref,
      number,
      title,
      url,
      column: "skipped",
      step: `已跳过不修${sev ? `（${sev}）` : ""}`,
      ...(last?.report && { report: last.report }),
      since,
      stages: [
        { state: "todo", note: "已跳过" },
        { state: "todo", note: "" },
        { state: "todo", note: "" },
        { state: "todo", note: "" },
      ],
      events: last ? [{
        kind: "work",
        title: `Bug 自动分诊 · 跳过${sev ? `（${sev}）` : ""}`,
        text: "判定为低性价比或无需自动修复，已沉淀为拒修判例",
        at: last.at,
        ...(last.report && { report: last.report }),
      }] : [],
      hints: [],
      models: [],
      writers: [],
      commands: project.dryRun ? [] : commandsOf(task),
      ...(bug && { bug }),
      triage: {
        state: "skipped",
        ...(last && { severity: last.severity, decision: last.decision }),
        ...(last?.report && { report: last.report }),
      },
    };
  }

  return undefined;
}

type Place = Pick<Card, "column" | "step" | "todo" | "since" | "until" | "queueRank">;

function placeOf(task: Task, settings: FlowSettings, sessions: Session[]): Place | undefined {
  const waiting = waitingFor(task);
  if (waiting) {
    const base = {
      slot: () => "等名额",
      children: () => "等子单都关闭",
      unreadable: () => "依赖写法读不出来",
      dependencies: () => `等 ${numbers(waiting.for === "dependencies" ? waiting.numbers : [])} 做完`,
    }[waiting.for]();
    const severity = autoQueuedSeverity(task);
    const step = severity ? `自动放行 ${SEVERITY_TEXT[severity]} · ${base}` : base;
    return { column: "queued", step, since: waiting.since, queueRank: newTaskRank(task) };
  }
  const again = waitingToContinueSince(task);
  if (again !== undefined) return { column: "queued", step: "等名额，继续处理", since: again, queueRank: 0 };

  const p = progressOf(task);
  const claim = currentClaim(task);
  if (!claim) return undefined;
  const since = claim.at ?? claim.since;
  switch (stageOf(task, p)) {
    case "developing": {
      const merging = sessions.some((s) => s.state === "running" && s.turns.at(-1)?.key.split("/")[2] === "base");
      return { column: "working", step: merging ? "合并前置" : "开发", since };
    }
    case "checking":
      return { column: "working", step: checkStep(task, settings), since };
    case "fixing":
      return { column: "working", step: fixStep(task, p.reworks), since };
    case "blocked":
    case "failed": {
      const { what, todo } = STOP[p.stop!];
      return { column: "attention", step: what, todo, since };
    }
    case "done":
      return { column: "done", step: "等合并", since, until: task.pr?.labels["auto:ready"] ?? since };
    default:
      return undefined;
  }
}

function checkStep(task: Task, settings: FlowSettings): string {
  const pr = task.pr!;
  if (pr.draft) return "等 PR 转成正式";
  if (settings.requireCi && pr.ci !== "passed") return "等 CI";
  const total = settings.reviewers.length;
  return total ? `审核 ${total - reviewersLeft(task, settings)}/${total}` : "检查";
}

function hintsOf(
  task: Task,
  sessions: Session[],
  { now, paused, draining, taskPaused, column }: { now: Time; paused: boolean; draining?: "machine" | "project"; taskPaused?: boolean; column: Card["column"] },
): string[] {
  const { issue } = task;
  const pr = currentPr(task);
  const p = progressOf(task);
  const stage = stageOf(task, p);
  const hints: string[] = [];
  if (issue?.labels["auto:quota"] !== undefined || pr?.labels["auto:quota"] !== undefined) {
    const resumeAt = sessions
      .filter((s) => s.state === "quota" && s.turns.length > 0 && s.quotaUntil !== undefined)
      .map((s) => s.quotaUntil! + QUOTA_RESUME_BUFFER)
      .sort((a, b) => a - b)[0];
    if (resumeAt !== undefined) {
      const hhmm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(resumeAt);
      hints.push(`模型额度用完，预计 ${hhmm} 自动续跑`);
    } else {
      hints.push("模型额度用完，等会话继续");
    }
  }
  if (releaseRequestedAt(task) !== undefined) hints.push("等别的机器接手");
  if (sessions.some((s) => s.humanAt !== undefined && now - s.humanAt < HUMAN_QUIET)) hints.push("有人在会话里操作");
  if ((paused || taskPaused) && (stage !== "done" || column === "queued")) hints.push("已暂停");
  else if (draining && column === "queued") hints.push(draining === "project" ? "流程已暂停（不接新单）" : "本机已暂停（不接新单）");
  if (stage === "done" && pr) {
    if (pr.mergeable === "conflict") hints.push("有冲突");
    if (pr.head !== p.doneHead) hints.push("完成后有新提交");
    if (pr.feedback.some((id) => !p.handledFeedback.has(id))) hints.push("有新评论");
    const deps = pr.stacked && Array.isArray(issue?.dependencies) ? issue.dependencies.filter((d) => dependencyState(d) !== "landed") : [];
    if (deps.length) hints.push(`先合并 ${numbers(deps.map((d) => d.number))} 的 PR`);
  }
  return hints;
}

const numbers = (list: number[]) => list.map((n) => `#${n}`).join("、");

/** 现在能按哪些按钮 */
export function commandsOf(task: Task): Command[] {
  if (waitingFor(task) || waitingToContinueSince(task) !== undefined) return ["unqueue"];
  if (!currentClaim(task)) {
    const labels = task.issue?.open ? task.issue.labels : undefined;
    if (labels?.["auto:bug-pending"] !== undefined) return ["approve", "skip", "retriage", "close"];
    if (labels?.["auto:bug-skipped"] !== undefined) return ["approve", "retriage"];
    return [];
  }
  const pr = currentPr(task);
  const stage = stageOf(task);
  const release: Command[] = releaseRequestedAt(task) === undefined ? ["release"] : [];
  switch (stage) {
    case "developing":
      // PR 刚建好、标签还没打上时，等一下再停
      return [...release, ...(pr ? [] : ["close" as const])];
    case "checking":
    case "fixing":
      return [...release, "stop"];
    case "blocked":
    case "failed":
      return [...(continueLabel(task, progressOf(task)) === undefined ? ["continue" as const] : []), ...release, pr ? "stop" : "close"];
    case "done":
      return pr?.state === "open" ? ["continue"] : [];
    default:
      return [];
  }
}

export function labelChange(task: Task, command: Exclude<Command, "close">): { target: "issue" | "pr"; add: Label[]; remove: Label[] } {
  const pr = currentPr(task);
  switch (command) {
    case "approve":
      return { target: "issue", add: ["auto:queued"], remove: ["auto:bug-pending", "auto:bug-skipped", "auto:bug-triaging"] };
    case "skip":
      return { target: "issue", add: ["auto:bug-skipped"], remove: ["auto:bug-pending", "auto:bug-triaging"] };
    case "retriage":
      // 清掉待拍板/跳过后其他机器即可认领，之后不能再移除“分诊中”。
      return { target: "issue", add: [], remove: ["auto:bug-triaging", "auto:bug-triaged", "auto:bug-pending", "auto:bug-skipped"] };
    case "continue":
      return pr ? { target: "pr", add: ["auto:resume"], remove: [] } : { target: "issue", add: ["auto:queued"], remove: [] };
    case "release":
      return { target: task.issue ? "issue" : "pr", add: ["auto:release"], remove: [] };
    case "stop":
      return { target: "pr", add: [], remove: ["auto:pr"] };
    case "unqueue": {
      if (waitingToContinueSince(task) !== undefined) return { target: "pr", add: [], remove: ["auto:resume"] };
      if (!task.issue) return { target: "pr", add: [], remove: ["auto:pr"] };
      return task.issue.labels["auto:queued"] === undefined ? { target: "pr", add: [], remove: ["auto:resume"] } : { target: "issue", add: [], remove: ["auto:queued"] };
    }
  }
}

/** 返工写明是谁没通过，其他的写在做什么 */
function fixStep(task: Task, reworks: Rework[]): string {
  const { cause, head } = reworks.at(-1)!;
  const name = fixName(reworks, (n) => `第 ${n} 次`);
  if (cause !== "review") return name;
  const verdicts = new Map((task.pr?.verdicts ?? []).filter((v) => v.head === head).map((v) => [v.reviewer, v.pass]));
  const rejected = [...verdicts].filter(([, pass]) => !pass).map(([reviewer]) => reviewer);
  return `${name}：${[rejected.join("、"), "审核不过"].filter(Boolean).join(" ")}`;
}
