import type { Outcome, Session, Time, TriageDecision, TriageSeverity, TriageVerdict, Turn } from "../model.ts";
import { quotaResetAt } from "./quota.ts";

/** 会话记录里和流程有关的一条 */
export type Entry = { at: Time } & (
  | { type: "message"; id?: string }
  | { type: "reply"; text: string }
  | { type: "error"; text: string }
  | { type: "other" }
);

export interface Transcript {
  entries: Entry[];
  role: Session["role"];
  head?: string;
  /** 已经停下来，不再运行 */
  settled: boolean;
  /** 平台报告的错误 */
  error?: string;
  updatedAt: Time;
  stopRequestedAt?: Time;
  pausedAt?: Time;
  discarded: boolean;
  /** 从消息编号取出 key；不是程序发的返回 undefined */
  keyOf(id: string): string | undefined;
}

/** 从会话记录还原程序派过哪些活、各自的结果 */
export function readTranscript(t: Transcript): Pick<Session, "turns" | "humanAt"> & { quotaUntil?: Time; quotaAt?: Time } {
  const turns: { key: string; replies: Entry[] }[] = [];
  let humanAt: Time | undefined;
  for (const [i, e] of t.entries.entries()) {
    if (e.type === "message") {
      if (e.id === undefined) continue;
      const key = t.keyOf(e.id);
      // 不是程序发的，还是同一件活。额度用完后的那条只是让它继续，不算人在操作
      if (key !== undefined) turns.push({ key, replies: [] });
      else if (!e.id.startsWith("resume:") && noticeAt(t.entries[i - 1]) === undefined) humanAt = e.at;
    }
    turns.at(-1)?.replies.push(e);
  }

  const quota = t.settled ? quotaOf(t) : undefined;
  return {
    turns: turns.map(({ key, replies }, i): Turn => {
      const last = i === turns.length - 1;
      if (last && !t.settled) return { key };
      const text = replies.findLast((e) => e.type === "reply")?.text;
      return { key, outcome: outcomeOf(t, replies, last), ...(text !== undefined && { report: reportOf(text) }) };
    }),
    ...(humanAt !== undefined && { humanAt }),
    ...(quota !== undefined && { quotaUntil: quota.until, quotaAt: quota.at }),
  };
}

function quotaOf(t: Transcript): { until: Time; at: Time } | undefined {
  const last = t.entries.at(-1);
  const fromEntry = noticeAt(last);
  if (fromEntry !== undefined) return { until: fromEntry, at: last!.at };
  if (t.error === undefined) return undefined;
  const at = last?.at ?? t.updatedAt;
  const fromError = quotaResetAt(t.error, at);
  return fromError === undefined ? undefined : { until: fromError, at };
}

function noticeAt(e: Entry | undefined): Time | undefined {
  return e && (e.type === "reply" || e.type === "error") ? quotaResetAt(e.text, e.at) : undefined;
}

/** 批量分诊每行一个 JSON。编号重复时两条都不采信，其他单仍可独立完成。 */
function batchVerdicts(text: string): TriageVerdict[] | undefined {
  const seen = new Map<number, TriageVerdict | undefined>();
  for (const line of text.split("\n")) {
    if (!line.trimStart().startsWith("{")) continue;
    let row: Partial<TriageVerdict>;
    try {
      row = JSON.parse(line);
    } catch {
      continue;
    }
    const { issue, decision, severity, report } = row;
    if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1) continue;
    if (seen.has(issue) || !decision || !["queue", "ask", "skip"].includes(decision) ||
        !severity || !["p0", "p1", "p2", "low"].includes(severity) ||
        typeof report !== "string" || !report.trim()) {
      seen.set(issue, undefined);
      continue;
    }
    seen.set(issue, { issue, decision, severity, report: withoutLocalLinks(report.trim()) });
  }
  return seen.size ? [...seen.values()].filter((v) => v !== undefined) : undefined;
}

function outcomeOf(t: Transcript, entries: Entry[], last: boolean): Outcome {
  if (t.discarded) return { kind: "crashed" };
  const end = entries.at(-1)!;
  const reply = end.type === "error" ? entries.at(-2) : end;
  if (t.role === "triage" && reply?.type === "reply") {
    const results = batchVerdicts(reply.text);
    if (results) return { kind: "triageBatch", results };
  }
  const data = end.type === "reply" ? lastJson(end.text)?.data : undefined;
  if (t.role === "review" && typeof data?.["pass"] === "boolean" && typeof data["head"] === "string") {
    const { head, pass } = data as { head: string; pass: boolean };
    // 有的模型只写短编号
    return { kind: "verdict", pass, head: head.length >= 7 && t.head?.startsWith(head) ? t.head : head };
  }
  if (
    t.role === "triage" && data?.["issue"] === undefined &&
    ["queue", "ask", "skip"].includes(String(data?.["decision"])) &&
    ["p0", "p1", "p2", "low"].includes(String(data?.["severity"]))
  ) {
    return { kind: "triage", decision: data!["decision"] as TriageDecision, severity: data!["severity"] as TriageSeverity };
  }
  if (t.role === "writer" && ["finished", "declined", "question"].includes(String(data?.["result"]))) {
    return { kind: data!["result"] as "finished" | "declined" | "question" };
  }
  const stopped = t.stopRequestedAt !== undefined && t.stopRequestedAt >= entries[0]!.at;
  const paused = t.pausedAt !== undefined && t.pausedAt >= entries[0]!.at;
  if (end.type !== "reply" || (last && (t.error !== undefined || stopped))) return { kind: last && paused ? "paused" : "crashed" };
  return { kind: "malformed" };
}

/** 指向本机文件的链接，发到平台上打不开，还会带出本机路径 */
const LOCAL_LINK = /\[([^\]\n]*)\]\((?:file:|\/)[^)\n]*?(?:#L(\d+)(?:-L?(\d+))?)?\)/g;

/** 只留文字；行号只写在地址里时补到文字后面 */
const withoutLocalLinks = (text: string) =>
  text.replace(LOCAL_LINK, (_, label: string, from?: string, to?: string) => (from && !/:\d/.test(label) ? `${label}:${from}${to ? `-${to}` : ""}` : label));

/** 结论之前的正文；没写正文就是整条回复 */
function reportOf(text: string): string {
  const found = lastJson(text);
  return withoutLocalLinks((found && found.before.replace(/`{3,}\w*\s*$/, "").trim()) || text);
}

/** 回复结尾那段很短的 JSON 结论，包在代码围栏里也认 */
export function lastJson(text: string): { data: Record<string, unknown>; before: string } | undefined {
  const found = /\{[^{}]*\}(?=[\s`]*$)/.exec(text);
  if (!found) return undefined;
  try {
    return { data: JSON.parse(found[0]) as Record<string, unknown>, before: text.slice(0, found.index) };
  } catch {
    return undefined;
  }
}
