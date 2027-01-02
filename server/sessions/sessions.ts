import type { Snapshot } from "../forge/forge.ts";
import type { Agent, Local, Ref, Session, Time } from "../model.ts";

export interface Base {
  /** PR 要指向的分支 */
  target: string;
  /** 还没合进来的前置分支 */
  unmerged: string[];
}

export interface Observed {
  local: Local;
  base?: Base;
  /** 用完额度的账号和恢复时间 */
  quota: Record<string, Time>;
  /** 只用来显示 */
  view?: { workspaceId: string; sessions: Record<string, { title: string; model: string; /** 每件活什么时候派的、什么时候停的 */ turns?: Record<string, { at: Time; endedAt?: Time; fallback?: "quota" | "failed" }> }> };
}

export interface Launch {
  key: string;
  role: Session["role"];
  agent: Agent;
  reviewer?: string;
  head?: string;
  fallbackReason?: "quota" | "failed";
  title: string;
  text: string;
  /** 同步工作树后才能验证上次审核提交是否仍在历史中。 */
  delta?: { from: string; fullText: string };
}

/** 定时任务的一次运行，记在本机记录里；任务后来改了或删了，也能靠它收尾 */
export interface RunMark {
  job: string;
  name: string;
  /** 记录 Issue */
  issue: number;
  slot: Time;
  head: string;
  timeout: Time;
}

export interface LocalRun {
  mark: RunMark;
  workspaceId: string;
  /** 建好工作区就崩溃时还没有会话 */
  session?: Session;
  /** 没有未提交或未推送的内容 */
  clean: boolean;
}

export interface TriageMember {
  issue: number;
  title: string;
  triggerAt: Time;
}

/** 首张单的编号和触发时间固定作为批次标识，兼容旧单张工作区。 */
export interface TriageMark extends TriageMember {
  others?: TriageMember[];
  head: string;
  timeout: Time;
}

export interface LocalTriage {
  mark: TriageMark;
  workspaceId: string;
  /** 本次分诊在工作区里开过的所有程序会话（含主模型重试与备用模型会话） */
  sessions: Session[];
  /** 用完额度的账号和恢复时间 */
  quota: Record<string, Time>;
  /** 没有未提交或未推送的内容 */
  clean: boolean;
  view?: { sessions: Record<string, { title: string; model: string }> };
}

/** 本机的工作区和会话。带 key 的操作可以放心重试，不会重复。 */
export interface Sessions {
  /** 每轮开始时调用一次 */
  refresh(): Promise<void>;
  /** 本机还留着工作区的单 */
  refs(): Promise<Ref[]>;
  read(snapshot: Snapshot): Promise<Observed>;
  prepareBase(snapshot: Snapshot): Promise<void>;
  start(snapshot: Snapshot, launch: Launch): Promise<void>;
  send(snapshot: Snapshot, session: string, key: string, text: string): Promise<void>;
  /** 向因额度用完而停住的会话发送“继续” */
  resume(session: string): Promise<void>;
  stop(session: string, reason?: "paused"): Promise<void>;
  /** 人指定返工回到这个会话 */
  choose(session: string): Promise<void>;
  /** 审核会话的结论作废，工作树回到 head */
  discard(snapshot: Snapshot, sessions: string[], head: string): Promise<void>;
  archive(snapshot: Snapshot): Promise<void>;
  /** 基准分支的最新提交 */
  trunkHead(): Promise<string>;
  /** 本机还没收尾的定时任务 */
  runs(): Promise<LocalRun[]>;
  /** 本机为定时任务保留的最近一次失败工作区 */
  failedRuns?(): Promise<Record<string, { slot: Time; workspaceId: string; sessionId?: string }>>;
  startRun(mark: RunMark, branch: string, launch: { agent: Agent; title: string; text: string }): Promise<void>;
  /** 向定时任务会话发送追问或续跑消息，按 key 去重 */
  sendRun?(session: string, key: string, text: string): Promise<void>;
  /** 收尾：keep 为 false 且干净时归档，keep 为 true 时保留工作区供排查并在下次运行前清理 */
  settleRun(run: LocalRun, options?: { keep?: boolean }): Promise<void>;
  /** 本机还没收尾的 Bug 自动分诊 */
  triages?(): Promise<LocalTriage[]>;
  prepareTriage?(mark: TriageMark, branch: string): Promise<void>;
  startTriage?(mark: TriageMark, branch: string, launch: { key: string; agent: Agent; title: string; text: string; fallbackReason?: "quota" | "failed" }): Promise<void>;
  sendTriage?(session: string, key: string, text: string): Promise<void>;
  settleTriage?(triage: LocalTriage, options?: { keep?: boolean }): Promise<void>;
}
