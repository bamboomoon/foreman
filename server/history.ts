/** 一张单走到哪、经过了什么，给界面看。只描述，不决定下一步。 */
import type { Stage, TicketEvent } from "../shared/board.ts";
import { reviewersLeft, stageOf, waitingToContinueSince } from "./flow.ts";
import { fixName, STOP } from "./forge/texts.ts";
import { progressOf, winners, type Rework } from "./journal.ts";
import { QUOTA_RESUME_BUFFER, type FlowSettings, type Local, type Outcome, type Session, type StopReason, type Task, type Time } from "./model.ts";
import { waitingFor } from "./ownership.ts";

export function lastReport(local: Local): string | undefined {
  const last = local.sessions.filter((s) => s.turns.length).sort((a, b) => a.lastActivityAt - b.lastActivityAt).at(-1);
  return last?.turns.at(-1)?.report;
}

const CI_STOPS = new Set<StopReason>(["ci_failed", "ci_missing", "fix_exhausted", "conflict"]);

export function stagesOf(task: Task, settings: FlowSettings): Stage[] {
  const p = progressOf(task);
  const { pr } = task;
  const total = settings.reviewers.length;
  const make = (at: number, state: Stage["state"], note: string): Stage[] =>
    [0, 1, 2, 3].map((i) => (i < at ? { state: "done", note: "" } : i === at ? { state, note } : { state: "todo", note: "" }));
  if (waitingFor(task) || waitingToContinueSince(task) !== undefined) return make(-1, "todo", "");
  const reviewed = pr && total ? `${total - reviewersLeft(task, settings)}/${total}` : "";
  switch (stageOf(task, p)) {
    case "checking":
      return settings.requireCi && pr?.ci !== "passed" ? make(1, "now", pr?.ci === "failed" ? "没通过" : "等结果") : make(2, "now", reviewed);
    case "fixing": {
      const { cause } = p.reworks.at(-1)!;
      const name = fixName(p.reworks, (n) => ` ${n}/${settings.rework.rows.length}`);
      return make(cause === "ci" || cause === "conflict" ? 1 : 2, "now", name);
    }
    case "blocked":
    case "failed":
      return make(!pr ? 0 : CI_STOPS.has(p.stop!) ? 1 : 2, "stopped", "停下了");
    case "done":
      return make(3, "now", "等你合并");
    default:
      return make(0, "now", "");
  }
}

const OUTCOME: Record<Exclude<Outcome["kind"], "verdict">, { kind: TicketEvent["kind"]; text: string }> = {
  finished: { kind: "work", text: "做完了" },
  declined: { kind: "work", text: "认为不用改" },
  question: { kind: "ask", text: "有问题要你决定" },
  crashed: { kind: "broken", text: "中断了，没有结果" },
  paused: { kind: "work", text: "已暂停" },
  triage: { kind: "work", text: "已分诊" },
  triageBatch: { kind: "work", text: "已返回批量分诊结果" },
  malformed: { kind: "broken", text: "没有给出结论" },
};
type View = Record<string, { model: string; turns?: Record<string, { at: Time; endedAt?: Time; fallback?: "quota" | "failed" }> }>;

const FALLBACK_TEXT: Record<"quota" | "failed", string> = {
  quota: "主模型额度用完，自动切换",
  failed: "主模型执行失败，自动切换",
};

/** 本机的会话有时间和回复；别的机器做的，从评论里的结论和进度记录补上 */
export function eventsOf(task: Task, sessions: Session[], view: View, options: { canResumeQuota?: boolean } = {}): TicketEvent[] {
  const claims = winners(task.claims);
  const start = claims.findLast((c) => c.fresh)?.round ?? 0;
  const events: TicketEvent[] = claims.filter((c) => c.round >= start).map((c) => ({
    kind: "claim", title: c.fresh ? "开始处理" : "接手", text: `由 ${c.name ?? c.machine.slice(0, 8)} 处理`, at: c.at ?? c.since,
  }));
  const reworks = reworksIn(task, start);
  const seen = new Set<string>();
  for (const s of sessions) {
    const { model = "", turns = {} } = view[s.id] ?? {};
    for (const [idx, { key, outcome, report }] of s.turns.entries()) {
      const [, round, step, epoch, attempt] = key.split("/");
      if (Number(round) < start) continue;
      const times = turns[key];
      const at = times?.endedAt ?? times?.at ?? s.startedAt;
      const base = { at, session: s.id, ...(report !== undefined && { report }) };
      const name = step === "rework" ? (reworks.get(`${epoch}/${attempt}`) ?? "返工") : step === "base" ? "合并前置" : "开发";
      if (step === "rework") seen.add(`${epoch}/${attempt}`);
      const isFallback = step === "review" && key.split("/")[7] === "fallback";
      const fallbackNote = isFallback ? (times?.fallback ? FALLBACK_TEXT[times.fallback] : "自动切换备用模型") : undefined;
      const title = s.reviewer === undefined ? name : isFallback ? `${s.reviewer} 审核（备用）` : `${s.reviewer} 审核`;
      if (s.state === "quota" && idx === s.turns.length - 1) {
        const quotaText = s.quotaUntil !== undefined
          ? `模型额度用完，预计 ${hhmmOf(s.quotaUntil + QUOTA_RESUME_BUFFER)} 自动续跑`
          : "模型额度用完，等会话继续";
        events.push({
          ...base,
          kind: "ask",
          title: `${title}（额度用完）`,
          text: [fallbackNote, quotaText, model].filter(Boolean).join(" · "),
          ...(options.canResumeQuota && { quotaResume: true }),
        });
      } else if (!outcome) events.push({ ...base, kind: "running", title: `${title}中`, text: [fallbackNote, model].filter(Boolean).join(" · ") });
      else if (outcome.kind === "verdict") {
        seen.add(`${s.reviewer} ${outcome.head}`);
        events.push({ ...base, kind: outcome.pass ? "pass" : "reject", title: `${title}${outcome.pass ? "通过" : "不通过"}`, text: [fallbackNote, model].filter(Boolean).join(" · ") });
      } else events.push({ ...base, kind: OUTCOME[outcome.kind].kind, title, text: [fallbackNote, OUTCOME[outcome.kind].text, model].filter(Boolean).join(" · ") });
    }
  }
  const untimed: TicketEvent[] = [];
  let verdicts = task.pr?.verdicts ?? [];
  const flush = (head?: string) => {
    const due = verdicts.filter((v) => head === undefined || v.head === head);
    verdicts = verdicts.filter((v) => !due.includes(v));
    for (const v of due) {
      if (!seen.has(`${v.reviewer} ${v.head}`)) untimed.push({ kind: v.pass ? "pass" : "reject", title: `${v.reviewer} 审核${v.pass ? "通过" : "不通过"}`, text: `提交 ${v.head.slice(0, 7)}` });
    }
  };
  let epoch = 0;
  let attempt = 0;
  for (const e of task.journal) {
    if (e.round < start) continue;
    if (e.type === "rework") {
      flush(e.head);
      const id = `${epoch}/${++attempt}`;
      if (!seen.has(id)) untimed.push({ kind: "work", title: reworks.get(id)!, text: "" });
    }
    // 本机的会话已经写了为什么停
    if (e.type === "stop" && !sessions.length) untimed.push({ kind: "ask", title: "停下了", text: STOP[e.reason].what });
    if (e.type === "continue") {
      epoch++;
      attempt = 0;
      events.push({ kind: "continue", title: "继续", text: "次数从零算", at: e.labelAt });
    }
  }
  flush();
  const ready = task.pr?.labels["auto:ready"];
  if (ready !== undefined) events.push({ kind: "done", title: "全部通过", text: "等你合并", at: ready });
  events.sort((a, b) => b.at! - a.at!);
  // 没有时间的放在开始处理的上面，彼此保持先后
  const claimAt = events.findIndex((e) => e.kind === "claim");
  events.splice(claimAt < 0 ? events.length : claimAt, 0, ...untimed.reverse());
  return events;
}

function hhmmOf(at: Time): string {
  return new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(at);
}

/** 每次修改叫什么，按“继续过几次/第几次修改”找 */
function reworksIn(task: Task, start: number): Map<string, string> {
  const names = new Map<string, string>();
  let epoch = 0;
  let current: Rework[] = [];
  for (const e of task.journal) {
    if (e.round < start) continue;
    if (e.type === "continue") {
      epoch++;
      current = [];
    }
    if (e.type !== "rework") continue;
    current.push(e);
    names.set(`${epoch}/${current.length}`, fixName(current, (n) => `第 ${n} 次`));
  }
  return names;
}
