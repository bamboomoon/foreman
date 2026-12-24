/** 任务面板的数据，后台和界面共用 */
import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const COLUMNS = { queued: "排队", working: "进行中", attention: "待你处理", done: "已完成" } as const;
export type Column = keyof typeof COLUMNS;

/** 都等同于人改标签或关单 */
export const commandSchema = z.enum(["continue", "stop", "close", "unqueue", "release"]);
export type Command = z.output<typeof commandSchema>;

const cardSchema = z.object({
  repo: z.string(),
  ref: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  pr: z.object({ number: z.number(), url: z.string() }).optional(),
  column: z.enum(["queued", "working", "attention", "done"]),
  /** 现在做到哪一步 */
  step: z.string(),
  /** 停下时要人做什么 */
  todo: z.string().optional(),
  hints: z.array(z.string()),
  /** 只读试跑：启用后会做什么；现在没事可做就没有 */
  plan: z.string().optional(),
  /** 正在跑的会话用的模型，只有本机的单才有 */
  models: z.array(z.string()),
  machine: z.object({ name: z.string(), mine: z.boolean() }).optional(),
  /** 开始排队、开始做、做完的时间 */
  since: z.number(),
  until: z.number().optional(),
  /** 本机的工作区，点卡片打开 */
  workspaceId: z.string().optional(),
  /** 返工可以回到哪些会话，两个以上才给选 */
  writers: z.array(z.object({ id: z.string(), title: z.string(), model: z.string(), current: z.boolean() })),
  commands: z.array(commandSchema),
});
export type Card = z.output<typeof cardSchema>;

const jobCardSchema = z.object({
  repo: z.string(),
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  days: z.array(z.number()),
  time: z.string(),
  timezone: z.string(),
  /** 记录 Issue */
  issue: z.number().optional(),
  next: z.number().optional(),
  last: z.object({ status: z.enum(["running", "quota", "ok", "failed", "skipped"]), text: z.string(), by: z.string(), at: z.number() }).optional(),
  /** 正在本机跑的工作区 */
  workspaceId: z.string().optional(),
  canRun: z.boolean(),
});
export type JobCard = z.output<typeof jobCardSchema>;

const boardSchema = z.object({
  /** 最近一次读平台的时间，0 是还没读过 */
  readAt: z.number(),
  used: z.number(),
  total: z.number().optional(),
  projects: z.array(z.object({
    repo: z.string(),
    paused: z.boolean(),
    used: z.number(),
    limit: z.number().optional(),
    /** 只读试跑才有。readAt 是最近一次读到的时间，还没读过就没有 */
    trial: z.object({ readAt: z.number().optional(), error: z.string().optional() }).optional(),
  })),
  cards: z.array(cardSchema),
  jobs: z.array(jobCardSchema),
});
export type Board = z.output<typeof boardSchema>;

export const boardRpc = defineRpc({ name: "board.read", input: z.object({}), output: boardSchema });
const card = { repo: z.string(), ref: z.string() };
export const commandRpc = defineRpc({ name: "board.command", input: z.object({ ...card, command: commandSchema }), output: z.object({}) });
export const runJobRpc = defineRpc({ name: "job.run", input: z.object({ repo: z.string(), id: z.string() }), output: z.object({}) });
export const chooseRpc = defineRpc({ name: "board.choose", input: z.object({ ...card, session: z.string() }), output: z.object({}) });
