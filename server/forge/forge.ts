import type { Dependency, JournalEntry, Label, Labels, Ref, Task, Time, TriageRecord, Verdict } from "../model.ts";
import type { ClaimOffer } from "../ownership.ts";

/** 一张单，加上执行动作需要的名字和分支。flow 只看 task。 */
export interface Snapshot {
  task: Task;
  title: string;
  url: string;
  prUrl?: string;
  /** PR 的分支；没有 PR 时是这张单该用的工作分支 */
  branch: string;
  /** PR 现在指向的分支 */
  base?: string;
  /** 还没进主干的前置 */
  upstream: { number: number; branch: string; commit: string }[];
}

export type NumberedDependency = Dependency & { branch?: string; commit?: string };

export interface RunClaim {
  /** 评论编号，递增 */
  id: number;
  machine: string;
  /** 哪一次运行，就是该跑的时间 */
  slot: Time;
}

export interface TriageClaim {
  /** 评论编号，递增 */
  id: number;
  machine: string;
  /** 响应的入口标签打上时间（或重分诊时间） */
  triggerAt: Time;
}

export interface TriageCandidate {
  number: number;
  title: string;
  url: string;
  open: boolean;
  /** 命中配置的入口标签及其最近打上时间 */
  entryLabels: Record<string, Time>;
  /** 现有的 auto:* 标签 */
  labels: Labels;
  /** 同一快照中的分诊认领记录 */
  claims?: TriageClaim[];
  /** 历次分诊结论 */
  triage: TriageRecord[];
  /** 手动点击“重新分诊”时写下的时间 */
  retriageAt?: Time;
  /** 设置 Issue 或定时任务记录 Issue 不参与分诊 */
  internal: boolean;
}

/** GitHub 和 GitLab 各实现一份，差异不出这一层 */
export interface Forge {
  /** 提示词里怎么称呼 */
  readonly words: { platform: string; cli: string; pr: string };
  /** 缺少的 auto:* 标签自动建好 */
  prepare(): Promise<void>;
  /** 现在可能有事要做的单 */
  list(): Promise<Ref[]>;
  read(ref: Ref): Promise<Snapshot>;
  /** 执行每个动作前重新核对归属 */
  owner(ref: Ref): Promise<string | undefined>;
  claim(ref: Ref, machine: { id: string; name: string }, offer: ClaimOffer): Promise<void>;
  label(number: number, add: Label[], remove: Label[]): Promise<void>;
  append(ref: Ref, pr: number | undefined, entry: JournalEntry, round: number): Promise<void>;
  /** 同一个 key 只有一条评论，原地更新 */
  note(number: number, key: string, value: string, body: string, options?: { forSessions?: boolean }): Promise<void>;
  verdict(pr: number, verdict: Verdict, body: string): Promise<void>;
  /** 用本机登录的账号发一条普通评论，和人自己写的一样 */
  comment(number: number, body: string): Promise<void>;
  retarget(pr: number, branch: string): Promise<void>;
  closeIssue(number: number): Promise<void>;
  issueBody(number: number): Promise<string>;
  setIssueBody(number: number, body: string): Promise<void>;
  /** 定时任务的认领评论，和单的认领分开 */
  runClaims(number: number): Promise<RunClaim[]>;
  claimRun(number: number, machine: { id: string; name: string }, slot: Time, text: string): Promise<void>;
  dropRunClaims(ids: number[]): Promise<void>;
  createIssue(title: string, body: string): Promise<number>;
  /** 检查登录、读写权限和基准分支；不指定分支就用仓库的默认分支 */
  inspect(trunk?: string): Promise<{ trunk: string; problems: string[] }>;
  /** 扫描带入口标签的开放 Issue；指定编号时只复核这一张单 */
  triageCandidates?(labels: string[], number?: number): Promise<TriageCandidate[]>;
  /** 统计自 dayStart 起全项目由自动分诊放行入队的数量（含当天已关闭/合并的） */
  triageDailyCount?(dayStart: Time): Promise<number>;
  triageClaims?(number: number): Promise<TriageClaim[]>;
  claimTriage?(number: number, machine: { id: string; name: string }, triggerAt: Time, text: string): Promise<void>;
  triageResult?(number: number, record: TriageRecord, body: string): Promise<void>;
}
