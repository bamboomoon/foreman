/** 一张单的事实、设置和动作。时间都是毫秒；平台上的时间用平台给的，不用本机时钟。 */

export type Time = number;
/** 限额恢复后再多等一会儿发“继续”，避免整点时钟偏差重撞限额 */
export const QUOTA_RESUME_BUFFER: Time = 2 * 60_000;
/** `issue:12` 或 `pr:34` */
export type Ref = string;

export const ISSUE_STATUS = [
  "auto:bug-triaging",
  "auto:bug-pending",
  "auto:bug-skipped",
  "auto:queued",
  "auto:in-progress",
  "auto:blocked",
  "auto:failed",
  "auto:done",
] as const;
export const PR_STATUS = ["auto:reviewing", "auto:fixing", "auto:ready", "auto:stopped"] as const;
export type Label =
  | (typeof ISSUE_STATUS)[number]
  | (typeof PR_STATUS)[number]
  | "auto:qa"
  | "auto:bug"
  | "auto:bug-triaged"
  | "auto:pr"
  | "auto:resume"
  | "auto:release"
  | "auto:quota";

/** 标签和它最近一次打上的时间 */
export type Labels = Partial<Record<Label, Time>>;

// ---- 平台上的事实：所有机器看到的都一样 ----

export type TriageDecision = "queue" | "ask" | "skip";
export type TriageSeverity = "p0" | "p1" | "p2" | "low";

export interface TriageRecord {
  decision: TriageDecision;
  severity: TriageSeverity;
  /** 响应的入口标签打上时间（或手动重分诊时间） */
  triggerAt: Time;
  /** 结论落库时间 */
  at: Time;
  /** 本次分诊是否实际自动打上了 auto:queued */
  autoQueued?: boolean;
  /** 降级为待拍板的原因：仅建议模式或超出当日自动放行上限 */
  downgraded?: "suggest" | "daily_limit";
  machine: string;
  name?: string;
  /** 给面板展示的分诊正文 */
  report?: string;
}

export interface Task {
  ref: Ref;
  project: string;
  /** 没有 Issue 的 PR 为空 */
  issue?: Issue;
  /** 从这张单的工作分支开出的最新一个 PR */
  pr?: PullRequest;
  claims: Claim[];
  journal: JournalEvent[];
  /** 程序留的提示，按 key 原地更新 */
  notes: Record<string, string>;
  /** 历次 Bug 自动分诊结论（按发布顺序） */
  triage?: TriageRecord[];
}

export interface Issue {
  open: boolean;
  /** 最近一次关闭的时间，重开后仍保留 */
  lastClosedAt?: Time;
  labels: Labels;
  dependencies: Dependency[] | "unreadable";
  hasOpenChildren: boolean;
}

export interface Dependency {
  number: number;
  open: boolean;
  notPlanned: boolean;
  doneLabel: boolean;
  claimed: boolean;
  pr: "none" | "open" | "merged" | "closed";
}

export interface PullRequest {
  number: number;
  state: "open" | "merged" | "closed";
  draft: boolean;
  /** 最近一次关闭或合并的时间，重开后仍保留 */
  lastClosedAt?: Time;
  head: string;
  headAt: Time;
  /** 目标是前置分支或合成分支，不是主干 */
  stacked: boolean;
  labels: Labels;
  ci: "none" | "pending" | "passed" | "failed";
  mergeable: "unknown" | "clean" | "conflict";
  /** 按发布顺序 */
  verdicts: Verdict[];
  /** 人写的评论和未解决讨论的编号 */
  feedback: string[];
}

export interface Verdict {
  reviewer: string;
  head: string;
  pass: boolean;
  /** 返工说明无需修改或仅更新 PR 说明后的复审标识 */
  recheck?: number | string;
}

export interface Claim {
  developerVersion?: string;
  /** 平台的评论编号，递增 */
  id: number;
  machine: string;
  round: number;
  /** 响应的是哪次打标签。之后发生的关闭、转交才算数，不受读到旧数据影响。 */
  since: Time;
  /** true 是从头开始，false 是接手别的机器 */
  fresh: boolean;
  /** 机器名和认领的时间，只用来显示 */
  name?: string;
  at?: Time;
}

export type ReworkCause = "review" | "ci" | "conflict" | "feedback";

export const BLOCKED_REASONS = ["needs_answer", "dependency_conflict", "dependency_void", "conflict", "disputed"] as const;
export const FAILED_REASONS = [
  "rework_exhausted",
  "fix_exhausted",
  "review_rejected",
  "ci_failed",
  "ci_missing",
  "session_crashed",
  "session_stuck",
  "no_result",
  "no_verdict",
  "unpushed",
] as const;
export type StopReason = (typeof BLOCKED_REASONS)[number] | (typeof FAILED_REASONS)[number];

/** 进度记录。只有归属的机器会追加。 */
export type JournalEvent = { round: number } & JournalEntry;
export type JournalEntry =
  | { type: "adopted" }
  | { type: "rework"; cause: ReworkCause; head: string; feedback: string[] }
  | { type: "rework-end"; result: "pushed" | "updated" | "resolved" | "declined" }
  | { type: "stop"; reason: StopReason; voided?: number[] }
  | { type: "continue"; labelAt: Time }
  | { type: "done"; head: string }
  /** 完成的标签已经打好，从此不再动它 */
  | { type: "handed-over" }
  /** 人去掉了 auto:pr */
  | { type: "off" };

// ---- 本机的事实 ----

export interface Local {
  sessions: Session[];
  workspace?: Workspace;
}

export interface Workspace {
  /** 没有未提交或未推送的内容 */
  clean: boolean;
  /** 起始分支是否包含全部前置 */
  base: "missing" | "conflict" | "ready";
}

export interface Session {
  id: string;
  /** 认不出来源的会话按 writer 算 */
  role: "writer" | "review" | "triage";
  reviewer?: string;
  /** 审核的提交 */
  head?: string;
  state: "running" | "ended" | "quota" | "unknown";
  /** 仅 state === "quota" 时存在，解析出的额度恢复时间 */
  quotaUntil?: Time;
  startedAt: Time;
  lastActivityAt: Time;
  /** 人最近一次发消息 */
  humanAt?: Time;
  /** 人在面板上指定返工回到这个会话的时间 */
  chosenAt?: Time;
  stopRequestedAt?: Time;
  /** 程序派的活，人发的消息不在里面 */
  turns: Turn[];
}

export interface Turn {
  key: string;
  /** 会话结束后才有；没有就当作崩溃 */
  outcome?: Outcome;
  /** 会话最后写给人看的说明 */
  report?: string;
}

export interface TriageVerdict {
  issue: number;
  decision: TriageDecision;
  severity: TriageSeverity;
  report: string;
}

export type Outcome =
  | { kind: "triageBatch"; results: TriageVerdict[] }
  | { kind: "finished" }
  | { kind: "declined" }
  | { kind: "question" }
  | { kind: "crashed" }
  | { kind: "paused" }
  | { kind: "verdict"; head: string; pass: boolean }
  | { kind: "triage"; decision: TriageDecision; severity: TriageSeverity }
  | { kind: "malformed" };

// ---- 设置 ----

export interface Agent {
  /** `提供方/模型`，和下面两项一起原样交给 sessions */
  model: string;
  thinking?: string;
  mode?: string;
  /** 额度按账号算 */
  account: string;
}

export interface FlowSettings {
  dev: Agent;
  requireCi: boolean;
  fixConflicts: boolean;
  reviewers: (Agent & { id: string; fallback?: Agent })[];
  reviewInParallel: boolean;
  /** enabled 管全部四种修改；rows 只管审核不过 */
  rework: { enabled: boolean; rows: ReworkRow[] };
  /** CI 失败和冲突连续几次没修好就停下 */
  fixAttempts: number;
  /** 会话崩溃或追问后仍没有结论时，新开会话再试几次 */
  retries: number;
  /** 会话正常结束却没按格式给出结果时，在原会话里最多追问几次 */
  asks: number;
  /** 多久没有新活动算卡死；reviewers 按审核者的名字 */
  timeouts: { dev: Time; rework: Time; reviewers: Record<string, Time> };
  /** 要求 CI 却一直没有出现，等多久 */
  ciGrace: Time;
  archive: boolean;
}

export type ReworkRow = { session: "original" } | { session: "new"; agent: Agent | "dev" };

export interface Limits {
  total?: number;
  perProject: Record<string, number | undefined>;
  /** 不接新单（本机排空或暂停时）：不分配新名额，也不认领新单 */
  paused?: boolean;
  /** 已暂停的项目：不分配新名额，也不认领这些项目的新单 */
  pausedProjects?: ReadonlySet<string>;
}

// ---- 动作：按顺序执行，前一个失败就不再往下 ----

export type Prompt = "base" | "dev" | "rework" | "review" | "recheck" | "recheck-meta" | "tidy" | "verdict" | "result";

export type Action =
  | { type: "label"; target: "issue" | "pr"; add: Label[]; remove: Label[] }
  | { type: "append"; entry: JournalEntry }
  | { type: "note"; target: "issue" | "pr"; key: string; value: string }
  | { type: "verdict"; verdict: Verdict }
  | { type: "retarget" }
  | { type: "prepare-base" }
  | { type: "start"; key: string; prompt: Prompt; role: Session["role"]; agent: Agent; reviewer?: string; head?: string; fallbackReason?: "quota" | "failed" }
  /** 在已有会话里派一件新活 */
  | { type: "send"; session: string; key: string; prompt: Prompt }
  /** 向因额度用完而停住的会话发送“继续” */
  | { type: "resume"; session: string }
  | { type: "stop"; session: string; reason?: "paused" }
  /** 审核会话改了文件：这些结论作废，工作树恢复到待审提交 */
  | { type: "discard-reviews"; sessions: string[] }
  | { type: "archive" };
