/** 任务面板的数据，后台和界面共用 */
import { z } from "zod";
import { pauseModeSchema } from "./settings.ts";

const columnSchema = z.enum(["queued", "working", "attention", "done", "skipped"]);
export type Column = z.output<typeof columnSchema>;

/** 都等同于人改标签或关单 */
export const commandSchema = z.enum(["continue", "stop", "close", "unqueue", "release", "approve", "skip", "retriage"]);
export type Command = z.output<typeof commandSchema>;

export const STAGES = ["开发", "CI", "审核", "可以合并"] as const;
/** 四道工序各到哪了，顺序同 STAGES */
const stageSchema = z.object({ state: z.enum(["done", "now", "stopped", "todo"]), note: z.string() });
export type Stage = z.output<typeof stageSchema>;

/** 这张单经过了什么。别的机器做的，只有结果，没有时间和回复 */
const eventSchema = z.object({
  kind: z.enum(["claim", "work", "running", "pass", "reject", "ask", "broken", "continue", "done"]),
  title: z.string(),
  text: z.string(),
  at: z.number().optional(),
  /** 会话的完整回复 */
  report: z.string().optional(),
  session: z.string().optional(),
  /** 这个进度会话当前因额度用完而停住，可直接点续跑 */
  quotaResume: z.boolean().optional(),
});
export type TicketEvent = z.output<typeof eventSchema>;

const cardSchema = z.object({
  repo: z.string(),
  ref: z.string(),
  number: z.number(),
  title: z.string(),
  url: z.string(),
  pr: z.object({ number: z.number(), url: z.string() }).optional(),
  column: columnSchema,
  /** 现在做到哪一步 */
  step: z.string(),
  /** 停下时要人做什么 */
  todo: z.string().optional(),
  /** 停下时会话最后的说明 */
  report: z.string().optional(),
  stages: z.array(stageSchema),
  /** 新的在前 */
  events: z.array(eventSchema),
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
  /** 这张单在本机被单独暂停了 */
  paused: z.boolean().optional(),
  /** 本机有因额度用完而停住的会话，可直接续跑 */
  quota: z.boolean().optional(),
  /** 返工可以回到哪些会话，两个以上才给选 */
  writers: z.array(z.object({ id: z.string(), title: z.string(), model: z.string(), current: z.boolean() })),
  commands: z.array(commandSchema),
  /** Bug 单标识（带 auto:qa / auto:bug 或经历过自动分诊），全生命周期保留便于与普通任务单区分 */
  bug: z.object({
    severity: z.enum(["p0", "p1", "p2", "low"]).optional(),
    auto: z.boolean().optional(),
  }).optional(),
  /** 排队卡片的调度优先级档位（与 scheduler 一致：0 继续、2 自动 P0、3 人工单、4 自动 P1） */
  queueRank: z.number().optional(),
  /** Bug 自动分诊相关展示信息 */
  triage: z.object({
    state: z.enum(["triaging", "pending", "skipped", "queued"]),
    severity: z.enum(["p0", "p1", "p2", "low"]).optional(),
    decision: z.enum(["queue", "ask", "skip"]).optional(),
    reason: z.string().optional(),
    report: z.string().optional(),
  }).optional(),
});
export type Card = z.output<typeof cardSchema>;

const jobCardSchema = z.object({
  repo: z.string(),
  id: z.string(),
  name: z.string(),
  enabled: z.boolean(),
  model: z.string(),
  days: z.array(z.number()),
  time: z.string(),
  timezone: z.string(),
  /** 记录 Issue */
  issue: z.number().optional(),
  next: z.number().optional(),
  last: z.object({
    status: z.enum(["running", "quota", "ok", "failed", "skipped"]),
    text: z.string(),
    by: z.string(),
    at: z.number(),
    startedAt: z.number().optional(),
    report: z.string().optional(),
  }).optional(),
  /** 本机当前阶段提示，例如自动重试或自动追问 */
  phase: z.string().optional(),
  /** 本机最近一次启动或轮询报错 */
  error: z.object({ message: z.string(), at: z.number() }).optional(),
  /** 正在本机跑的工作区，或上次失败保留的工作区 */
  workspaceId: z.string().optional(),
  /** 对应的会话，用于直接打开 */
  sessionId: z.string().optional(),
  canRun: z.boolean(),
});
export type JobCard = z.output<typeof jobCardSchema>;

export const boardSchema = z.object({
  /** 最近一次读平台的时间，0 是还没读过 */
  readAt: z.number(),
  used: z.number(),
  total: z.number().optional(),
  projects: z.array(z.object({
    repo: z.string(),
    pause: pauseModeSchema,
    used: z.number(),
    limit: z.number().optional(),
    /** 只读试跑才有。readAt 是最近一次读到的时间，还没读过就没有 */
    trial: z.object({ readAt: z.number().optional(), error: z.string().optional() }).optional(),
  })),
  cards: z.array(cardSchema),
  jobs: z.array(jobCardSchema),
  /** 本机当前处于限额冷却期的账号（提供方）及预计恢复时间 */
  quotas: z.array(z.object({ account: z.string(), until: z.number() })).default([]),
});
export type Board = z.output<typeof boardSchema>;
