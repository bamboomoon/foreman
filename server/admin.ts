/** 设置页背后的操作 */
import { stat } from "node:fs/promises";
import type { Forge } from "./forge/forge.ts";
import { Git } from "./git.ts";
import { completeJobs, createRecordIssue } from "./periodic.ts";
import { parseTeam, renderTeam, type TeamStore } from "./team.ts";

export interface Inspection { repo: string; trunk: string; problems: string[] }

/** 仅检查本机目录是否存在、是 git 仓库且 origin 与指定仓库一致（不发网络请求） */
export async function inspectDir(dir: string, expectedRepo?: string): Promise<{ ok: true; repo: string } | { ok: false; problem: string }> {
  if (!(await stat(dir).catch(() => undefined))?.isDirectory()) return { ok: false, problem: `本机没有这个目录：${dir}` };
  const origin = await new Git(dir).repo();
  if (!origin) return { ok: false, problem: "这个目录不是 git 仓库，或者没有 origin 远端" };
  const repo = expectedRepo ?? origin;
  if (repo.toLowerCase() !== origin.toLowerCase()) return { ok: false, problem: `这个目录的 origin 是 ${origin}，不是 ${repo}` };
  return { ok: true, repo };
}

/** 看一个目录能不能接进来。problems 为空才能启用。 */
export async function inspect(connect: (repo: string) => Forge, input: { dir: string; repo?: string; trunk?: string; issue?: number }): Promise<Inspection> {
  const fail = (problem: string): Inspection => ({ repo: input.repo ?? "", trunk: input.trunk ?? "", problems: [problem] });
  const local = await inspectDir(input.dir, input.repo);
  if (!local.ok) return fail(local.problem);
  const { repo } = local;
  const forge = connect(repo);
  const { trunk, problems } = await forge.inspect(input.trunk);
  if (input.issue !== undefined && !problems.length) {
    try {
      const state = parseTeam(await forge.issueBody(input.issue));
      if (state.status === "invalid") problems.push(`设置 Issue #${input.issue}：${state.error}`);
    } catch (error) {
      problems.push(`读不到设置 Issue #${input.issue}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return { repo, trunk, problems };
}

/** 新建设置 Issue，沿用本机已有的团队设置 */
export async function createSettingsIssue(teams: TeamStore, forge: Forge, repo: string): Promise<number> {
  const state = await teams.read(repo, undefined, forge);
  if (state.status === "invalid") throw new Error(`本机存的团队设置有问题：${state.error}`);
  const jobs = await completeJobs(state.values.jobs, state.values.jobs, createRecordIssue(forge), Date.now());
  return forge.createIssue("Foreman 设置", renderTeam({ ...state.values, jobs }));
}
