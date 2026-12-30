import type { Claim, JournalEvent, StopReason, Task, Time } from "./model.ts";

export type Rework = Extract<JournalEvent, { type: "rework" }> & { result?: "pushed" | "updated" | "resolved" | "declined" };

/** 从进度记录算出的当前情况 */
export interface Progress {
  adopted: boolean;
  /** 继续过几次，用来区分每次继续后的会话 */
  epoch: number;
  /** 最近一次继续用掉的标签 */
  continuedLabelAt?: Time;
  /** 最近一次继续之后的返工 */
  reworks: Rework[];
  /** 已经交给会话处理过的人工评论 */
  handledFeedback: Set<string>;
  /** 已经为它停过的作废前置 */
  acknowledgedVoid: Set<number>;
  stop?: StopReason;
  doneHead?: string;
  handedOver: boolean;
  off: boolean;
}

/** 每一轮的获胜者：编号最小的认领评论 */
export function winners(claims: Claim[]): Claim[] {
  const byRound = new Map<number, Claim>();
  for (const claim of claims) {
    const best = byRound.get(claim.round);
    if (!best || claim.id < best.id) byRound.set(claim.round, claim);
  }
  return [...byRound.values()].sort((a, b) => a.round - b.round);
}

export function progressOf(task: Task): Progress {
  const won = winners(task.claims);
  const current = won.at(-1)?.round ?? 0;
  const start = won.findLast((c) => c.fresh)?.round ?? 0;
  const p: Progress = {
    adopted: false,
    epoch: 0,
    reworks: [],
    handledFeedback: new Set(),
    acknowledgedVoid: new Set(),
    handedOver: false,
    off: false,
  };
  for (const e of task.journal) {
    if (e.round < start) continue;
    switch (e.type) {
      case "adopted":
        p.adopted = true;
        break;
      case "rework":
        p.reworks.push({ ...e });
        for (const id of e.feedback) p.handledFeedback.add(id);
        break;
      case "rework-end": {
        const last = p.reworks.at(-1);
        if (last) last.result = e.result;
        break;
      }
      case "stop":
        for (const n of e.voided ?? []) p.acknowledgedVoid.add(n);
        // 换了机器就接着做，不沿用上一台的停止
        if (e.round === current) p.stop = e.reason;
        break;
      case "continue":
        p.epoch++;
        p.continuedLabelAt = e.labelAt;
        p.reworks = [];
        delete p.stop;
        delete p.doneHead;
        p.handedOver = false;
        p.off = false;
        break;
      case "done":
        p.doneHead = e.head;
        break;
      case "handed-over":
        p.handedOver = true;
        break;
      case "off":
        p.off = true;
        break;
    }
  }
  return p;
}
