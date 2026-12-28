import { holdsSlot, waitingToContinueSince } from "./flow.ts";
import type { Limits, Ref, Task } from "./model.ts";
import { claimOffer, currentClaim, type ClaimOffer } from "./ownership.ts";

export interface Plan {
  /** 本机已完成的单，人要求继续，并且拿到了名额 */
  grants: Ref[];
  claims: { ref: Ref; offer: ClaimOffer }[];
}

/** 把本机的空名额分出去。先是要求继续的单，再是转交的，最后是新单；同类先到先得。 */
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
    if (offer) wanted.push({ task, rank: offer.fresh ? 2 : 1, since: offer.since, offer });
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
