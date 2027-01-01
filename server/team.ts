/** 团队设置的读写。正本在设置 Issue 的正文里，本机留一份上次有效的。 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { firstError, teamSchema, type Team } from "../shared/settings.ts";
import type { Forge } from "./forge/forge.ts";
import { completeJobs, createRecordIssue } from "./periodic.ts";
import { completeTriage } from "./triage.ts";

export type TeamState = { status: "ready"; revision: string; values: Team } | { status: "invalid"; revision: string; error: string };
export type SaveResult = { status: "saved"; revision: string; values: Team } | { status: "conflict" };

const MARK = "<!-- foreman:settings -->";

export function renderTeam(values: Team): string {
  return `${MARK}
Foreman 的团队设置，全队的机器都读这里。请在 Foreman 的设置页里改，不要直接编辑；也不要关闭或删除这张 Issue。

\`\`\`json
${JSON.stringify({ version: 1, ...values }, null, 2)}
\`\`\`
`;
}

export function parseTeam(body: string): TeamState {
  const revision = revisionOf(body);
  const invalid = (error: string): TeamState => ({ status: "invalid", revision, error });
  if (!body.startsWith(MARK)) return invalid("这张 Issue 不是 Foreman 的设置 Issue");
  // 提示词里也可能有 ```，但在 JSON 里不会出现在行首
  const json = /^```json\r?\n([^]*?)^```/m.exec(body)?.[1];
  if (!json) return invalid("正文里找不到设置");
  let data: unknown;
  try {
    data = JSON.parse(json);
  } catch {
    return invalid("正文里的设置不是合法的 JSON");
  }
  const parsed = teamSchema.safeParse(data);
  if (parsed.success) return { status: "ready", revision, values: parsed.data };
  const { path, message } = firstError(parsed.error);
  return invalid(`${path}：${message}`);
}

const revisionOf = (body: string) => createHash("sha256").update(body.replaceAll("\r\n", "\n").trim()).digest("hex");

// 认领记录只保存配置指纹，提示词留在团队设置中。显式排序以免字段顺序影响版本。
export function developerVersion(d: Team["dev"]): string {
  return revisionOf(JSON.stringify([d.model, d.thinking, d.mode, d.prompt, d.timeoutMinutes]));
}

export class TeamStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "team");
  }

  /** 没有设置 Issue 时，本机那份就是正本 */
  async read(repo: string, issue: number | undefined, forge: Forge): Promise<TeamState> {
    if (issue === undefined) return parseTeam(this.local(repo) ?? renderTeam(teamSchema.parse({})));
    const body = await forge.issueBody(issue);
    const state = parseTeam(body);
    if (state.status === "ready" && body !== this.local(repo)) this.keep(repo, body);
    return state;
  }

  init(repo: string, trunk: string): void {
    if (this.local(repo) === undefined) this.keep(repo, renderTeam(teamSchema.parse({ trunk })));
  }

  /** 上次有效的设置，设置 Issue 读不出来时用 */
  lastValid(repo: string): Team | undefined {
    const body = this.local(repo);
    const state = body === undefined ? undefined : parseTeam(body);
    return state?.status === "ready" ? state.values : undefined;
  }

  async save(repo: string, issue: number | undefined, forge: Forge, revision: string, values: Team): Promise<SaveResult> {
    const before = await this.read(repo, issue, forge);
    if (before.revision !== revision) return { status: "conflict" };
    // 没有设置 Issue 时只能只读试跑，不往平台上建东西
    const now = Date.now();
    const prev = before.status === "ready" ? before.values : undefined;
    const jobs = await completeJobs(values.jobs, prev?.jobs ?? [], issue === undefined ? undefined : createRecordIssue(forge), now);
    const triage = completeTriage(values.triage, prev?.triage, now);
    // 第一份历史配置也供升级前没有版本号的在途单使用。
    const devHistory = [...(prev?.devHistory ?? values.devHistory)];
    if (prev && developerVersion(prev.dev) !== developerVersion(values.dev)
      && !devHistory.some((d) => developerVersion(d) === developerVersion(prev.dev))) {
      devHistory.push(prev.dev);
    }
    const saved = { ...values, jobs, triage, devHistory };
    const body = renderTeam(saved);
    if (issue !== undefined) await forge.setIssueBody(issue, body);
    this.keep(repo, body);
    return { status: "saved", revision: revisionOf(body), values: saved };
  }

  private file(repo: string): string {
    return join(this.dir, `${repo.toLowerCase().replace("/", "__")}.md`);
  }

  private local(repo: string): string | undefined {
    try {
      return readFileSync(this.file(repo), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private keep(repo: string, body: string): void {
    mkdirSync(this.dir, { recursive: true });
    writeFileSync(this.file(repo), body);
  }
}
