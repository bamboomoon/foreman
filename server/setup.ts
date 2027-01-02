import { stat } from "node:fs/promises";
import { activeReviewers, type AgentChoice, type Machine, type ProjectEntry, type Team } from "../shared/settings.ts";
import type { Project, Setup } from "./engine.ts";
import type { Forge } from "./forge/forge.ts";
import { GitHub } from "./forge/github.ts";
import type { Agent, FlowSettings } from "./model.ts";
import type { Records } from "./records.ts";
import { LocalSessions } from "./sessions/local.ts";
import type { Sessions } from "./sessions/sessions.ts";
import { developerVersion, type TeamStore } from "./team.ts";
import type { Tool } from "./tools/tool.ts";

const MINUTE = 60_000;

export function developersOf(team: Team): NonNullable<Project["developers"]> {
  const versions = new Map([...team.devHistory, team.dev].map((d) => [
    developerVersion(d), { agent: agentOf(d), timeout: d.timeoutMinutes * MINUTE, prompt: d.prompt },
  ]));
  return { active: developerVersion(team.dev), legacy: versions.values().next().value!, versions };
}

export function flowSettings(team: Team): FlowSettings {
  const { dev, reviewers, rework, requireCi, fixConflicts, fixAttempts, reviewInParallel, retries, asks, archive, ciGraceMinutes } = team;
  return {
    dev: agentOf(dev),
    requireCi,
    fixConflicts,
    fixAttempts,
    reviewers: activeReviewers(team).map((r) => ({ id: r.id, ...agentOf(r), ...(r.fallback && { fallback: agentOf(r.fallback) }) })),
    reviewInParallel,
    rework: {
      enabled: rework.enabled,
      rows: rework.rows.map((r) => (r.session === "new" ? { session: "new", agent: r.agent === "dev" ? "dev" : agentOf(r.agent) } : r)),
    },
    retries,
    asks,
    timeouts: {
      dev: dev.timeoutMinutes * MINUTE,
      rework: rework.timeoutMinutes * MINUTE,
      reviewers: Object.fromEntries(reviewers.map((r) => [r.id, r.timeoutMinutes * MINUTE])),
    },
    ciGrace: ciGraceMinutes * MINUTE,
    archive,
  };
}

/** 在 Paseo 里一个提供方就是一个账号 */
function agentOf({ model, thinking, mode }: AgentChoice): Agent {
  return { model, account: model.split("/")[0]!, ...(thinking && { thinking }), ...(mode && { mode }) };
}

export interface SessionProjectOptions {
  repo: string;
  trunk: string;
  dir: string;
  postCreateScript?: string;
  postCreateTimeoutMs?: number;
  log?: (message: string) => void;
}

export interface LoaderOptions {
  machineId: string;
  hostname: string;
  teams: TeamStore;
  log(message: string): void;
  forge?: (repo: string, trunk: string) => Forge;
  sessions: (project: SessionProjectOptions) => Sessions;
}

export const sessionsOn = (tool: Tool, records: Records): LoaderOptions["sessions"] => (project) => new LocalSessions(tool, records, project);

/** 每轮开始时把本机设置和团队设置合成引擎要的样子 */
export class Loader {
  /** 现在有问题的项目，给设置页看 */
  readonly problems = new Map<string, string>();
  private readonly o: LoaderOptions;
  /** 会话记录有缓存，设置没变就一直用同一个 */
  private readonly parts = new Map<string, { key: string; forge: Forge; sessions: Sessions; prepared: boolean }>();

  constructor(options: LoaderOptions) {
    this.o = options;
  }

  async load(machine: Machine): Promise<Setup> {
    const active = machine.projects.filter((p) => p.mode !== "off");
    for (const repo of this.problems.keys()) if (!active.some((p) => p.repo === repo)) this.problems.delete(repo);
    const projects = await Promise.all(active.map((p) => this.project(p)));
    return {
      machine: { id: this.o.machineId, name: machine.name || this.o.hostname },
      pause: machine.pause,
      projects: projects.filter((p) => p !== undefined),
      incomplete: active.some((p, i) => p.mode === "on" && !projects[i]),
      ...(machine.total !== null && { total: machine.total }),
    };
  }

  private async project(entry: ProjectEntry): Promise<Project | undefined> {
    const { repo, dir, limit } = entry;
    try {
      if (!(await stat(dir).catch(() => undefined))?.isDirectory()) {
        this.report(repo, `本机没有这个目录：${dir}，请在项目本机设置里更换代码目录`);
        return undefined;
      }
      const { team, problem } = await this.team(entry);
      if (problem) this.report(repo, `团队设置读不出来，${team ? "沿用上次有效的" : "先不处理这个项目"}：${problem}`);
      if (!team) return undefined;
      const parts = this.partsFor(repo, team.trunk, dir, entry.postCreateScript, entry.postCreateTimeoutMinutes);
      if (entry.mode === "on" && !parts.prepared) {
        await parts.forge.prepare();
        parts.prepared = true;
      }
      if (!problem) this.problems.delete(repo);
      return {
        repo,
        trunk: team.trunk,
        dryRun: entry.mode !== "on",
        pause: team.pause,
        settings: flowSettings(team),
        developers: developersOf(team),
        reviewScope: team.reviewScope,
        triage: team.triage,
        joinTriage: entry.triage,
        jobs: team.jobs,
        joinJobs: entry.jobs,
        prompts: (() => {
          const reviewerFallbacks = Object.fromEntries(team.reviewers.flatMap((r) => (r.fallback?.prompt ? [[r.id, r.fallback.prompt]] : [])));
          return {
            ...(team.dev.prompt && { dev: team.dev.prompt }),
            ...(team.rework.prompt && { rework: team.rework.prompt }),
            reviewers: Object.fromEntries(team.reviewers.flatMap((r) => (r.prompt ? [[r.id, r.prompt]] : []))),
            ...(Object.keys(reviewerFallbacks).length > 0 && { reviewerFallbacks }),
          };
        })(),
        forge: parts.forge,
        sessions: parts.sessions,
        ...(limit !== undefined && { limit }),
      };
    } catch (error) {
      this.report(repo, messageOf(error));
      return undefined;
    }
  }

  /** 读不出来就沿用上次有效的，不退回默认值 */
  private async team({ repo, issue }: ProjectEntry): Promise<{ team?: Team; problem?: string }> {
    let problem: string;
    try {
      const state = await this.o.teams.read(repo, issue, this.connect(repo));
      if (state.status === "ready") return { team: state.values };
      problem = state.error;
    } catch (error) {
      problem = messageOf(error);
    }
    const team = this.o.teams.lastValid(repo);
    return { problem, ...(team && { team }) };
  }

  private report(repo: string, message: string): void {
    if (this.problems.get(repo) !== message) this.o.log(`${repo} ${message}`);
    this.problems.set(repo, message);
  }

  /** 换了编程工具，会话要重新接 */
  forget(): void {
    this.parts.clear();
  }

  connect(repo: string, trunk = "main"): Forge {
    return this.o.forge?.(repo, trunk) ?? new GitHub(repo, trunk);
  }

  private partsFor(repo: string, trunk: string, dir: string, postCreateScript?: string, postCreateTimeoutMinutes?: number) {
    const key = JSON.stringify([trunk, dir, postCreateScript ?? "", postCreateTimeoutMinutes ?? ""]);
    const known = this.parts.get(repo);
    if (known?.key === key) return known;
    const parts = {
      key,
      forge: this.connect(repo, trunk),
      sessions: this.o.sessions({
        repo,
        trunk,
        dir,
        log: this.o.log,
        ...(postCreateScript !== undefined && { postCreateScript }),
        ...(postCreateTimeoutMinutes !== undefined && { postCreateTimeoutMs: postCreateTimeoutMinutes * MINUTE }),
      }),
      prepared: false,
    };
    this.parts.set(repo, parts);
    return parts;
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
