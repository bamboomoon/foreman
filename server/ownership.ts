import { progressOf, winners, type Progress } from "./journal.ts";
import type { Claim, Dependency, Task, Time } from "./model.ts";

export function currentClaim(task: Task): Claim | undefined {
  return winners(task.claims).at(-1);
}

/** 已完成，而且完成之后没有被要求继续 */
export function isDone(task: Task, p: Progress): boolean {
  if (p.doneHead === undefined) return false;
  // 标签还没打上时又有了新提交，之前的结论不算
  return p.handedOver || task.pr?.labels["auto:ready"] !== undefined || task.pr?.head === p.doneHead;
}

/** 当前这轮认领在什么时候结束；还没结束就是 undefined */
export function endedAt(task: Task, p: Progress = progressOf(task)): Time | undefined {
  const claim = currentClaim(task);
  if (!claim) return undefined;
  const { pr, issue } = task;
  const prClosed = pr?.lastClosedAt ?? -Infinity;
  if (pr && pr.state !== "open" && prClosed > claim.since) return prClosed;
  if (p.handedOver) return undefined;
  // 关闭后又重开也算结束，要人重新打标签
  const last = Math.max(prClosed, issue?.lastClosedAt ?? -Infinity);
  return last > Math.max(claim.since, p.continuedLabelAt ?? -Infinity) ? last : undefined;
}

/** 这张单当前这轮的 PR；以前关掉的不算 */
export function currentPr(task: Task) {
  const { pr } = task;
  if (!pr || pr.state === "open") return pr;
  return (pr.lastClosedAt ?? 0) > (currentClaim(task)?.since ?? Infinity) ? pr : undefined;
}

export function releaseRequestedAt(task: Task): Time | undefined {
  const at = (task.issue ?? task.pr)?.labels["auto:release"];
  const claim = currentClaim(task);
  return at !== undefined && claim && at > claim.since ? at : undefined;
}

/** landed：改动已在主干；ready：做完等合并 */
export function dependencyState(d: Dependency): "landed" | "ready" | "pending" | "void" {
  if (d.pr === "merged") return "landed";
  if (d.pr === "closed" || (d.notPlanned && !d.open)) return "void";
  if (d.doneLabel) return "ready";
  if (d.open) return "pending";
  return d.claimed ? "void" : "landed";
}

export interface ClaimOffer {
  developerVersion?: string;
  round: number;
  fresh: boolean;
  /** 触发它的标签的时间，也用来排队 */
  since: Time;
}

/** 这台机器现在能不能认领这张单（不看名额） */
export function claimOffer(task: Task, machine: string): ClaimOffer | undefined {
  const claim = currentClaim(task);
  const ended = endedAt(task);
  if (claim && ended === undefined) {
    const since = releaseRequestedAt(task);
    if (since === undefined || claim.machine === machine) return undefined;
    return { round: claim.round + 1, fresh: false, since };
  }
  const since = startRequestedAt(task);
  if (since === undefined || since <= (ended ?? -Infinity)) return undefined;
  if (!prerequisitesMet(task)) return undefined;
  return { round: (claim?.round ?? 0) + 1, fresh: true, since };
}

export type Waiting = { since: Time } & ({ for: "slot" | "children" | "unreadable" } | { for: "dependencies"; numbers: number[] });

/** 排着队的单在等什么；没在排队就是 undefined */
export function waitingFor(task: Task): Waiting | undefined {
  const ended = endedAt(task);
  if (currentClaim(task) && ended === undefined) return undefined;
  const since = startRequestedAt(task);
  if (since === undefined || since <= (ended ?? -Infinity)) return undefined;
  if (prerequisitesMet(task)) return { since, for: "slot" };
  const { dependencies, hasOpenChildren } = task.issue!;
  if (dependencies === "unreadable") return { since, for: "unreadable" };
  if (hasOpenChildren) return { since, for: "children" };
  return { since, for: "dependencies", numbers: dependencies.filter((d) => !["landed", "ready"].includes(dependencyState(d))).map((d) => d.number) };
}

function startRequestedAt(task: Task): Time | undefined {
  const { issue } = task;
  const pr = task.pr?.state === "open" ? task.pr : undefined;
  const times: (Time | undefined)[] = [];
  if (issue) {
    if (!issue.open) return undefined;
    times.push(issue.labels["auto:queued"]);
    if (pr) times.push(pr.labels["auto:resume"]);
  } else {
    // 草稿还没写完，转成正式 PR 再开始
    if (!pr || pr.draft || pr.labels["auto:pr"] === undefined) return undefined;
    times.push(pr.labels["auto:pr"], pr.labels["auto:resume"]);
  }
  const present = times.filter((t) => t !== undefined);
  return present.length ? Math.max(...present) : undefined;
}

function prerequisitesMet({ issue, pr }: Task): boolean {
  // 代码已经在 PR 里了，不再等前置
  if (!issue || pr?.state === "open") return true;
  if (issue.hasOpenChildren || issue.dependencies === "unreadable") return false;
  return issue.dependencies.every((d) => ["landed", "ready"].includes(dependencyState(d)));
}
