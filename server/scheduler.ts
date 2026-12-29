import { holdsSlot, waitingToContinueSince } from "./flow.ts";
import type { Limits, Ref, Task, TriageSeverity } from "./model.ts";
import { claimOffer, currentClaim, endedAt, type ClaimOffer } from "./ownership.ts";

export interface Plan {
  /** 本机已完成的单，人要求继续，并且拿到了名额 */
  grants: Ref[];
  claims: { ref: Ref; offer: ClaimOffer }[];
}

/** 自动放行时，发完分诊评论到打上 auto:queued 之间的最大正常间隔 */
const AUTO_QUEUE_WINDOW = 5 * 60_000;

/**
 * 当前排队是否由自动分诊放行而来，是则返回分诊独立定级；人工排队或人工覆写入队返回 undefined。
 */
export function autoQueuedSeverity(task: Task): TriageSeverity | undefined {
  const queuedAt = task.issue?.labels["auto:queued"];
  if (queuedAt === undefined) return undefined;
  const last = task.triage?.at(-1);
  if (!last?.autoQueued) return undefined;
  const ended = endedAt(task);
  if (ended !== undefined && last.at <= ended) return undefined;
  // 人工在分诊放行很久之后取消排队又重打，或经过其他流程后再手动打 auto:queued，一律按人工单算
  if (queuedAt > last.at + AUTO_QUEUE_WINDOW) return undefined;
  return last.severity;
}

/**
 * 空名额分配优先级（数值越小越优先）：
 * 0. 本机已完成要求继续（auto:resume）
 * 1. 转交的单（auto:release）
 * 2. 自动分诊放行的 p0 Bug
 * 3. 人工排队的新单（含从 auto:bug-pending / auto:bug-skipped 人工覆写入队的 Bug）
 * 4. 自动分诊放行的 p1 及以下 Bug
 */
export function newTaskRank(task: Task): number {
  const severity = autoQueuedSeverity(task);
  if (severity === "p0") return 2;
  if (severity !== undefined) return 4;
  return 3;
}

/** 把本机的空名额分出去。先是要求继续的单，再是转交的，再是自动放行 p0 Bug、人工新单、自动放行 p1 Bug；同类先到先得。 */
export function plan(tasks: Task[], machine: string, limits: Limits): Plan {
  if (limits.paused) return { grants: [], claims: [] };
  const used = new Map<string, number>();
  let total = 0;
  const take = (project: string) => {
    total++;
    used.set(project, (used.get(project) ?? 0) + 1);
  };
  const free = (project: string) =>
    total < (limits.total ?? Infinity) && (used.get(project) ?? 0) < (limits.perProject[project] ?? Infinity);

  const wanted: { task: Task; rank: number; since: number; offer?: ClaimOffer }[] = [];
  for (const task of tasks) {
    if (currentClaim(task)?.machine === machine && holdsSlot(task)) take(task.project);
    if (limits.pausedProjects?.has(task.project)) continue;
    if (currentClaim(task)?.machine === machine) {
      const since = waitingToContinueSince(task);
      if (since !== undefined) wanted.push({ task, rank: 0, since });
    }
    const offer = claimOffer(task, machine);
    if (offer) wanted.push({ task, rank: offer.fresh ? newTaskRank(task) : 1, since: offer.since, offer });
  }
  wanted.sort((a, b) => a.rank - b.rank || a.since - b.since || a.task.ref.localeCompare(b.task.ref));

  const result: Plan = { grants: [], claims: [] };
  for (const { task, offer } of wanted) {
    // 接手已完成的单只做收尾，不占名额
    const needsSlot = !offer || offer.fresh || holdsSlot(task);
    if (needsSlot) {
      if (!free(task.project)) continue;
      take(task.project);
    }
    if (offer) result.claims.push({ ref: task.ref, offer });
    else result.grants.push(task.ref);
  }
  return result;
}
