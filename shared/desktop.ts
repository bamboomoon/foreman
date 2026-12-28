/** 客户端的界面和主进程之间的约定 */
import { z } from "zod";
import type { Board, Command } from "./board.ts";
import type { Provider } from "./models.ts";
import { machineSchema, type ProjectEntry, type Team } from "./settings.ts";

export const desktopSchema = z.object({
  /** 会话开在哪个编程工具里 */
  tool: z.enum(["alma", "alma-herdr", "paseo"]).default("alma"),
  notify: z.boolean().default(true),
  machine: machineSchema.default(() => machineSchema.parse({})),
});
export type DesktopSettings = z.output<typeof desktopSchema>;

export interface DesktopState {
  settings: DesktopSettings;
  /** 设置文件坏了，什么都没在跑 */
  broken?: string;
  hostname: string;
  tool: { connected: boolean; error?: string };
  board: Board;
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
  setMode(repo: string, mode: ProjectEntry["mode"]): Promise<void>;
  createIssue(repo: string): Promise<{ issue: number }>;
  useIssue(repo: string, issue: number): Promise<void>;
  readTeam(repo: string): Promise<TeamState>;
  saveTeam(repo: string, revision: string, values: Team): Promise<{ status: "saved"; revision: string; values: Team } | { status: "conflict" }>;
  models(): Promise<Provider[]>;
  command(repo: string, ref: string, command: Command): Promise<void>;
  setTaskPaused(repo: string, ref: string, paused: boolean): Promise<void>;
  resumeQuota(repo: string, ref: string, session: string): Promise<void>;
  clearQuota(account: string): Promise<void>;
  answer(repo: string, ref: string, text: string): Promise<void>;
  choose(repo: string, ref: string, session: string): Promise<void>;
  runJob(repo: string, id: string): Promise<void>;
  openSession(session: string): Promise<void>;
  openWorkspace(place: string): Promise<void>;
  openExternal(url: string): Promise<void>;
  /** 选代码目录；取消了就是 undefined */
  pickFolder(): Promise<string | undefined>;
  /** 登录电脑时启动；没打包的版本设不了，是 undefined */
  loginItem(): Promise<boolean | undefined>;
  setLoginItem(open: boolean): Promise<void>;
}

/** 界面能调用的，主进程只认这些名字 */
export const API: (keyof Api)[] = [
  "state", "refresh", "saveSettings", "addProject", "setMode", "createIssue", "useIssue", "readTeam", "saveTeam", "models",
  "command", "setTaskPaused", "resumeQuota", "clearQuota", "answer", "choose", "runJob", "openSession", "openWorkspace", "openExternal", "pickFolder", "loginItem", "setLoginItem",
];
export type Reply = { ok: true; value: unknown } | { ok: false; error: string };
