/** 只给旧的 Paseo 插件用，插件删掉时一起删 */
import { defineRpc, defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { boardSchema, commandSchema } from "./board.ts";
import { machineSchema, teamSchema } from "./settings.ts";

export const machineSettings = defineSettings({ id: "machine", scope: "host", version: 1, schema: machineSchema });

export const boardRpc = defineRpc({ name: "board.read", input: z.object({}), output: boardSchema });
const card = { repo: z.string(), ref: z.string() };
export const commandRpc = defineRpc({ name: "board.command", input: z.object({ ...card, command: commandSchema }), output: z.object({}) });
export const runJobRpc = defineRpc({ name: "job.run", input: z.object({ repo: z.string(), id: z.string() }), output: z.object({}) });
export const chooseRpc = defineRpc({ name: "board.choose", input: z.object({ ...card, session: z.string() }), output: z.object({}) });

/** 团队设置存在哪：设置 Issue，没有就在本机 */
const where = z.object({ repo: z.string(), issue: z.number().optional() });
const team = z.discriminatedUnion("status", [
  z.object({ status: z.literal("ready"), revision: z.string(), values: teamSchema }),
  z.object({ status: z.literal("invalid"), revision: z.string(), error: z.string() }),
]);

/** 看一个目录能不能接进来 */
export const inspectRpc = defineRpc({
  name: "project.inspect",
  input: z.object({ dir: z.string(), repo: z.string().optional(), trunk: z.string().optional(), issue: z.number().optional() }),
  output: z.object({ repo: z.string(), trunk: z.string(), problems: z.array(z.string()) }),
});

/** 刚加进来的项目：本机还没有团队设置时，按仓库的默认分支建一份 */
export const initTeamRpc = defineRpc({ name: "team.init", input: z.object({ repo: z.string(), trunk: z.string() }), output: z.object({}) });

/** 新建设置 Issue，沿用本机现有的团队设置 */
export const createIssueRpc = defineRpc({
  name: "team.create-issue",
  input: z.object({ repo: z.string() }),
  output: z.object({ issue: z.number() }),
});

export const readTeamRpc = defineRpc({ name: "team.read", input: where, output: team });

export const saveTeamRpc = defineRpc({
  name: "team.save",
  input: where.extend({ revision: z.string(), values: teamSchema }),
  output: z.discriminatedUnion("status", [z.object({ status: z.literal("saved"), revision: z.string(), values: teamSchema }), z.object({ status: z.literal("conflict") })]),
});

export const statusRpc = defineRpc({
  name: "status",
  input: z.object({}),
  output: z.object({
    machine: z.string(),
    problems: z.array(z.object({ repo: z.string(), message: z.string() })),
    log: z.array(z.object({ at: z.number(), message: z.string() })),
  }),
});
