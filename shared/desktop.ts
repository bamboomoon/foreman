/** 客户端的界面和主进程之间的约定 */
import { z } from "zod";
import type { Board, Command } from "./board.ts";
import type { Provider } from "./models.ts";
import { machineSchema, type ProjectEntry, type Team } from "./settings.ts";

export const desktopSchema = z.object({
  /** 会话开在哪个编程工具里 */
  tool: z.enum(["alma", "paseo"]).default("alma"),
  notify: z.boolean().default(true),
  machine: machineSchema.default(() => machineSchema.parse({})),
});
export type DesktopSettings = z.output<typeof desktopSchema>;

export type WorktreeKind = "task" | "job" | "triage";

export type WorktreeStage =
  | "running"
  | "paused"
  | "attention"
  | "queued"
  | "done"
  | "ended"
  | "off"
  | "failed_kept"
  | "unknown";

export interface WorktreeItem {
  id: string;
  repo: string;
  kind: WorktreeKind;
  /** 单子标识，例如 issue:12 或 pr:34 */
  ref?: string;
  number?: number;
  title: string;
  url?: string;
  pr?: { number: number; url: string };
  branch: string;
  dir: string;
  stage: WorktreeStage;
  stageLabel: string;
  /** 工作树里是否有正在运行的会话 */
  hasRunningSession: boolean;
  /** 是否属于运行中（禁止删除） */
  running: boolean;
  /** 是否尚未到可合并阶段（删除前需提示确认） */
  beforeMergeable: boolean;
  /** 存在未提交或未跟踪改动（禁止删除，避免丢弃代码） */
  uncommitted: boolean;
  /** 存在未推送到远端的提交（删除工作树后仍保留在本地分支中） */
  unpushed: boolean;
  /** 工作区内的会话数 */
  sessions: number;
  /** 是否在当前任务面板中有对应卡片，可直接跳转 */
  inBoard?: boolean;
}

export interface DesktopState {
  settings: DesktopSettings;
  /** 设置文件坏了，什么都没在跑 */
  broken?: string;
  hostname: string;
  tool: { connected: boolean; error?: string };
  board: Board;
  /** 本机当前记录的 worktree 数量，供左侧导航显示 */
  worktreeCount: number;
  problems: { repo: string; message: string }[];
  /** 新的在前 */
  log: { at: number; message: string }[];
}

export type TeamState = { status: "ready"; revision: string; values: Team } | { status: "invalid"; revision: string; error: string };

/** 都会把失败原因抛出来，直接显示给人看 */
export interface Api {
  state(): Promise<DesktopState>;
  refresh(): Promise<void>;
  saveSettings(settings: DesktopSettings): Promise<void>;
  addProject(dir: string): Promise<{ repo: string }>;
  setProjectDir(repo: string, dir: string): Promise<void>;
  setMode(repo: string, mode: ProjectEntry["mode"]): Promise<void>;
  createIssue(repo: string): Promise<{ issue: number }>;
  useIssue(repo: string, issue: number): Promise<void>;
  readTeam(repo: string): Promise<TeamState>;
  saveTeam(repo: string, revision: string, values: Team): Promise<{ status: "saved"; revision: string; values: Team } | { status: "conflict" }>;
  models(): Promise<Provider[]>;
  worktrees(): Promise<WorktreeItem[]>;
  removeWorktree(placeId: string): Promise<void>;
  command(repo: string, ref: string, command: Command): Promise<void>;
  setTaskPaused(repo: string, ref: string, paused: boolean): Promise<void>;
  resumeQuota(repo: string, ref: string, session: string): Promise<void>;
  clearQuota(account: string): Promise<void>;
  answer(repo: string, ref: string, text: string): Promise<void>;
  choose(repo: string, ref: string, session: string): Promise<void>;
  runJob(repo: string, id: string): Promise<void>;
  openSession(session: string): Promise<void>;
  openWorkspace(place: string): Promise<void>;
  openFolder(dir: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** 选代码目录；取消了就是 undefined */
  pickFolder(): Promise<string | undefined>;
  /** 选项目下的 worktree 创建后脚本文件（默认定位到该项目根目录），返回可直接执行的命令；取消了就是 undefined */
  pickScript(repo: string): Promise<string | undefined>;
  /** 登录电脑时启动；没打包的版本设不了，是 undefined */
  loginItem(): Promise<boolean | undefined>;
  setLoginItem(open: boolean): Promise<void>;
}

/** 界面能调用的，主进程只认这些名字 */
export const API: (keyof Api)[] = [
  "state", "refresh", "saveSettings", "addProject", "setProjectDir", "setMode", "createIssue", "useIssue", "readTeam", "saveTeam", "models",
  "worktrees", "removeWorktree",
  "command", "setTaskPaused", "resumeQuota", "clearQuota", "answer", "choose", "runJob", "openSession", "openWorkspace", "openFolder", "openExternal", "pickFolder", "pickScript", "loginItem", "setLoginItem",
];
export type Reply = { ok: true; value: unknown } | { ok: false; error: string };
