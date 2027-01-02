/** 设置的样子和默认值，后台和设置页共用。 */
import { z } from "zod";
import { unknownJobPlaceholders, validTimezone } from "./jobs.ts";
import { unknownPlaceholders, unknownTriagePlaceholders } from "./prompts.ts";

const minutes = (value: number) => z.number("要填数字").positive("要大于 0").default(value);

const agent = z.object({
  /** 提供方/模型 */
  model: z.string().regex(/^[^/]+\/.+$/, "请选择模型"),
  thinking: z.string().optional(),
  mode: z.string().optional(),
});

/** 不填就用默认提示词，以后默认的改进了也能跟上 */
const prompt = z
  .string()
  .refine((text) => unknownPlaceholders(text).length === 0, { error: (issue) => `不认识的占位符：${unknownPlaceholders(String(issue.input)).join("、")}` })
  .optional();

const triagePrompt = z
  .string()
  .refine((text) => unknownTriagePlaceholders(text).length === 0, { error: (issue) => `不认识的占位符：${unknownTriagePlaceholders(String(issue.input)).join("、")}` })
  .optional();

const reworkRow = z.discriminatedUnion("session", [z.object({ session: z.literal("original") }), z.object({ session: z.literal("new"), agent: z.union([agent, z.literal("dev")]) })]);

const agy = (model: string, thinking: string) => ({ model: `antigravity/${model}`, thinking, mode: "full-access" });

/** 定时任务 */
const job = agent.extend({
  /** 建好后不变，用来认出是哪个任务 */
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string().trim().min(1, "要填名字"),
  enabled: z.boolean().default(false),
  /** 0 是周日 */
  days: z.array(z.number().int().min(0).max(6)).min(1, "至少选一天"),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "写成 03:00 这样"),
  timezone: z.string().refine(validTimezone, "不认识的时区"),
  skipUnchanged: z.boolean().default(false),
  prompt: z
    .string()
    .trim()
    .min(1, "要写提示词")
    .refine((text) => unknownJobPlaceholders(text).length === 0, { error: (issue) => `不认识的占位符：${unknownJobPlaceholders(String(issue.input)).join("、")}` }),
  timeoutMinutes: minutes(60),
  /** 下面两项由程序填：记录 Issue 的编号；从什么时候开始算，之前的时间点不补跑 */
  issue: z.number().int().positive().optional(),
  since: z.number().default(0),
});
export type Job = z.output<typeof job>;

export const pauseModeSchema = z.enum(["off", "drain", "all"]);
export type PauseMode = z.output<typeof pauseModeSchema>;

export const triageModeSchema = z.enum(["off", "suggest", "auto"]);
export type TriageMode = z.output<typeof triageModeSchema>;

const triage = z.object({
  mode: triageModeSchema.default("off"),
  batchSize: z.number("要填数字").int("要填整数").min(1, "每批至少 1 张").max(20, "每批最多 20 张").default(20),
  labels: z.array(z.string().trim().min(1, "标签不能为空")).min(1, "至少填一个入口标签").default(["auto:qa", "auto:bug"]),
  dailyLimit: z.number("要填数字").int("要填整数").positive("要大于 0").default(3),
  timezone: z.string().refine(validTimezone, "不认识的时区").default("Asia/Shanghai"),
  agent: agent.default(agy("gemini-4-carbon", "high")),
  fallback: agent.extend({ prompt: triagePrompt }).optional(),
  prompt: triagePrompt,
  timeoutMinutes: minutes(30),
});
export type TriageSettings = z.output<typeof triage>;

function migratePause(raw: unknown): unknown {
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as Record<string, unknown>;
    if (obj["pause"] === undefined && typeof obj["paused"] === "boolean") {
      return { ...obj, pause: obj["paused"] ? "all" : "off" };
    }
  }
  return raw;
}

function migrateTeam(raw: unknown): unknown {
  const next = migratePause(raw);
  if (next && typeof next === "object" && !Array.isArray(next)) {
    const obj = next as Record<string, unknown>;
    if (obj["reviewEnabled"] === undefined && Array.isArray(obj["reviewers"]) && obj["reviewers"].length === 0) {
      return { ...obj, reviewEnabled: false };
    }
  }
  return next;
}

const developer = agent.extend({ prompt, timeoutMinutes: minutes(60) });

const teamBase = z.object({
  pause: pauseModeSchema.default("off"),
  trunk: z.string().trim().min(1, "要填基准分支").default("main"),
  // dev 始终是唯一启用项，也兼容旧设置。
  inactiveDevs: z.array(developer).default([]),
  devHistory: z.array(developer).default([]),
  reviewScope: z.enum(["incremental", "full"]).default("incremental"),
  dev: developer.default({ ...agy("gemini-4-neon", "high"), timeoutMinutes: 60 }),
  requireCi: z.boolean().default(true),
  ciGraceMinutes: minutes(30),
  fixConflicts: z.boolean().default(true),
  /** CI 失败和冲突连续几次没修好就停下 */
  fixAttempts: z.number("要填数字").int("要填整数").positive("要大于 0").default(5),
  /** 是否开启自动审核；关闭时仍保留已配置的 reviewers 等设置 */
  reviewEnabled: z.boolean().default(true),
  /** 保留全部审核者配置，包括已暂停的审核者 */
  reviewers: z
    .array(agent.extend({
      id: z.string().regex(/^[\w.-]+$/, "只能用字母、数字、点、横线和下划线"),
      paused: z.boolean().default(false),
      fallback: agent.extend({ prompt }).optional(),
      prompt,
      timeoutMinutes: minutes(60),
    }))
    .refine((all) => new Set(all.map((r) => r.id)).size === all.length, "审核者的名字不能重复")
    .default([{ id: "carbon", paused: false, ...agy("gemini-4-carbon", "high"), timeoutMinutes: 60 }]),
  reviewInParallel: z.boolean().default(true),
  rework: z
    .object({
      enabled: z.boolean().default(true),
      rows: z.array(reworkRow).min(1, "至少留一行").default([
        { session: "original" },
        { session: "original" },
        { session: "new", agent: agy("gemini-4-neon", "xhigh") },
        { session: "new", agent: agy("gemini-4-carbon", "high") },
      ]),
      prompt,
      timeoutMinutes: minutes(60),
    })
    .prefault({}),
  retries: z.number("要填数字").int("要填整数").nonnegative("不能小于 0").default(1),
  asks: z.number("要填数字").int("要填整数").nonnegative("不能小于 0").default(3),
  archive: z.boolean().default(true),
  triage: triage.prefault({}),
  jobs: z.array(job).refine((all) => new Set(all.map((j) => j.id)).size === all.length, "任务编号重复").default([]),
});

/** 团队设置：存在设置 Issue 里，全队一致 */
export const teamSchema = z.preprocess(migrateTeam, teamBase);

export type Team = z.output<typeof teamSchema>;
export type AgentChoice = z.output<typeof agent>;

export function activeReviewers({ reviewEnabled, reviewers }: Team) {
  return reviewEnabled ? reviewers.filter((r) => !r.paused) : [];
}

const project = z.object({
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "写成 owner/name"),
  /** 本机克隆好的代码目录 */
  dir: z.string().min(1),
  /** 设置 Issue 的编号；没有时团队设置只存在本机，只能只读试跑 */
  issue: z.number().int().positive().optional(),
  /** 本机在这个项目里同时做几张单，不填表示不限 */
  limit: z.number().int().positive().optional(),
  /** 参不参与抢定时任务 */
  jobs: z.boolean().default(true),
  /** 参不参与 Bug 自动分诊 */
  triage: z.boolean().default(true),
  /** 新建 worktree 成功后在工作树根目录执行的脚本（失败不影响主流程） */
  postCreateScript: z.string().optional(),
  /** worktree 创建后脚本超时（分钟），不填默认 5 分钟 */
  postCreateTimeoutMinutes: z.number("要填数字").positive("要大于 0").optional(),
  /** off：不管这个项目；dry：只记录打算做什么；on：启用 */
  mode: z.enum(["off", "dry", "on"]).default("off"),
});

const machineBase = z
  .object({
    /** 便于辨认的机器名，不填用主机名 */
    name: z.string().default(""),
    /** 本机合计上限，null 表示不限 */
    total: z.number().int().positive().nullable().default(2),
    pause: pauseModeSchema.default("off"),
    projects: z.array(project).default([]),
  })
  .refine((m) => new Set(m.projects.map((p) => p.repo.toLowerCase())).size === m.projects.length, "同一个仓库只能加一次")
  .refine((m) => m.total !== null || m.projects.every((p) => p.limit !== undefined), "本机合计上限和项目上限至少填一个")
  .refine((m) => m.projects.every((p) => p.mode !== "on" || p.issue !== undefined), "启用前要先有设置 Issue");

/** 本机设置：只管这台机器 */
export const machineSchema = z.preprocess(migratePause, machineBase);

export type Machine = z.output<typeof machineSchema>;
export type ProjectEntry = Machine["projects"][number];

/** 第一条错误，带上是哪一项 */
export function firstError(error: z.ZodError): { path: string; message: string } {
  const [issue] = error.issues;
  return { path: issue!.path.join("."), message: issue!.message };
}
