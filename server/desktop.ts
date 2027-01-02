/** 客户端的后台：读设置、连编程工具、定时调度，给界面提供数据和操作。不依赖 Electron。 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { desktopSchema, type Api, type DesktopSettings, type DesktopState, type WorktreeItem, type WorktreeStage } from "../shared/desktop.ts";
import { activeReviewers, firstError, type ProjectEntry, type Team } from "../shared/settings.ts";
import { createSettingsIssue, inspect, inspectDir } from "./admin.ts";
import { Engine } from "./engine.ts";
import type { Forge } from "./forge/forge.ts";
import { Git } from "./git.ts";
import type { PlaceRecord } from "./records.ts";
import { Records } from "./records.ts";
import { Loader, sessionsOn } from "./setup.ts";
import { TeamStore } from "./team.ts";
import { normalizePath } from "./tools/alma-worktrees.ts";
import { connect } from "./tools/connect.ts";
import type { Place, Tool } from "./tools/tool.ts";

const LOG_LINES = 200;

export interface DesktopOptions {
  dataDir: string;
  /** 有新情况，界面该重读了 */
  changed?(): void;
  interval?: number;
  /** 多久看一次会话跑完没有 */
  watchInterval?: number;
  open?: (kind: DesktopSettings["tool"]) => Promise<{ tool: Tool; close(): Promise<void> }>;
  forge?: (repo: string, trunk: string) => Forge;
}

type Handlers = Omit<Api, "pickFolder" | "pickScript" | "openExternal" | "openSession" | "openWorkspace" | "openFolder" | "loginItem" | "setLoginItem">;

export class Desktop implements Handlers {
  private readonly o: DesktopOptions;
  private readonly file: string;
  private settings: DesktopSettings;
  private broken: string | undefined;
  private readonly recent: { at: number; message: string }[] = [];
  private readonly teams: TeamStore;
  private readonly records: Records;
  private readonly loader: Loader;
  private readonly engine: Engine;
  private link: { tool: Tool; close(): Promise<void> } | undefined;
  private linking: Promise<Tool> | undefined;
  private toolError: string | undefined;
  private timers: NodeJS.Timeout[] = [];
  private runningBefore = new Set<string>();
  private livePlaceIds: Set<string> | undefined;
  private mutating = 0;
  private worktreeOp: Promise<void> = Promise.resolve();
  private stopped = false;

  constructor(options: DesktopOptions) {
    this.o = options;
    const { dataDir, forge } = options;
    this.file = join(dataDir, "settings.json");
    this.settings = desktopSchema.parse({});
    this.read();
    const log = (message: string) => this.log(message);
    this.teams = new TeamStore(dataDir);
    this.records = new Records(dataDir, log);
    this.loader = new Loader({
      machineId: machineId(dataDir), hostname: hostname(), teams: this.teams, log, ...(forge && { forge }),
      sessions: (project) => sessionsOn(this.link!.tool, this.records)(project),
    });
    this.engine = new Engine({
      load: () => this.loader.load(this.settings.machine),
      log,
      pausedRound: (key) => this.records.pausedRound(key),
      setPaused: (key, round) => this.records.setPaused(key, round),
      clearQuota: (account) => this.records.clearQuota(account, Date.now()),
    });
  }

  start(): void {
    this.timers = [
      setInterval(() => void this.tick(), this.o.interval ?? 2 * 60_000),
      setInterval(() => void this.watch(), this.o.watchInterval ?? 10_000),
    ];
    void this.tick();
  }

  /** 不再调度。已经开的会话留在工具里跑完 */
  async stop(): Promise<void> {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    await this.engine.idle();
    await this.link?.close();
  }

  // ---- 调度 ----

  async tick(): Promise<void> {
    if (this.stopped || this.broken || this.mutating > 0) return;
    try {
      const tool = await this.tool();
      // 连不上就原地等，不认领，也不算失败
      const places = await tool.places();
      this.livePlaceIds = new Set(places.map((p) => p.id));
      this.toolError = undefined;
    } catch (error) {
      await this.disconnected(error);
      return;
    }
    if (this.settings.machine.projects.length) {
      try {
        await this.engine.tick();
      } catch (error) {
        this.log(`出错：${messageOf(error)}`);
      }
    }
    if (this.link) {
      await this.link.tool.places().then((places) => { this.livePlaceIds = new Set(places.map((p) => p.id)); }).catch(() => {});
    }
    this.o.changed?.();
  }

  /** 会话一结束就接着走，不用等下一轮 */
  private async watch(): Promise<void> {
    if (this.toolError !== undefined) return this.tick();
    if (this.stopped || !this.link) return;
    const { tool } = this.link;
    try {
      const places = await this.ownPlaces(tool);
      const running = new Set((await Promise.all(places.map((p) => tool.sessions(p)))).flat().filter((s) => s.running).map((s) => s.id));
      const ended = [...this.runningBefore].some((id) => !running.has(id));
      this.runningBefore = running;
      if (ended) await this.tick();
    } catch {
      // 工具断了，还是刚好有工作区被删，由下一轮判断
      await this.tick();
    }
  }

  /** 工具重启后地址可能变了，下次重新连 */
  private async disconnected(error: unknown): Promise<void> {
    const message = messageOf(error);
    if (this.toolError !== message) this.log(`连不上编程工具，先等着：${message}`);
    this.toolError = message;
    await this.unlink();
    this.o.changed?.();
  }

  /** Foreman 建的、现在还在的工作区 */
  private async ownPlaces(tool: Tool): Promise<string[]> {
    const own = new Set(this.records.data.places.map((p) => p.id));
    if (!own.size) return [];
    const places = await tool.places();
    this.livePlaceIds = new Set(places.map((p) => p.id));
    return places.map((p) => p.id).filter((id) => own.has(id));
  }

  private async unlink(): Promise<void> {
    const { link } = this;
    this.link = undefined;
    this.livePlaceIds = undefined;
    this.loader.forget();
    await link?.close().catch(() => {});
  }

  private async tool(): Promise<Tool> {
    if (this.link) return this.link.tool;
    const kind = this.settings.tool;
    this.linking ??= (this.o.open ?? ((k) => connect(`${k}=${toolUrl(k)}`, this.o.dataDir)))(kind)
      .then((link) => {
        this.link = link;
        return link.tool;
      })
      .finally(() => (this.linking = undefined));
    return this.linking;
  }

  // ---- 设置 ----

  private read(): void {
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    try {
      this.settings = desktopSchema.parse(JSON.parse(text));
    } catch (error) {
      // 不退回默认值：默认值里没有项目，一保存就把原来的盖掉了
      this.broken = `本机设置读不出来，先停着。请修好或删掉 ${this.file}：${messageOf(error)}`;
      this.log(this.broken);
    }
  }

  async saveSettings(next: DesktopSettings): Promise<void> {
    if (this.broken) throw new Error(this.broken);
    const checked = desktopSchema.safeParse(next);
    if (!checked.success) throw new Error(firstError(checked.error).message);
    if (checked.data.tool !== this.settings.tool) await this.leaveTool();
    this.settings = checked.data;
    mkdirSync(this.o.dataDir, { recursive: true });
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.settings, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
    this.o.changed?.();
    void this.tick();
  }

  /** 一张单从头到尾用同一个工具 */
  private async leaveTool(): Promise<void> {
    await this.engine.idle();
    // 连不上时不知道哪些已经被人删了，都算还在
    const places = this.link ? await this.ownPlaces(this.link.tool).catch(() => undefined) : undefined;
    const left = this.records.data.places.filter((p) => !places || places.includes(p.id!));
    if (left.length) throw new Error(`${left.map((p) => `${p.project} ${p.branch}`).join("、")} 还在现在的编程工具里。等这些单合并或关闭、清理完再换；关了“归档工作树”的，要自己在工具里删`);
    await this.unlink();
    this.toolError = undefined;
  }

  private entry(repo: string): ProjectEntry {
    const entry = this.settings.machine.projects.find((p) => p.repo === repo);
    if (!entry) throw new Error(`没有添加 ${repo}`);
    return entry;
  }

  private async saveProjects(projects: ProjectEntry[]): Promise<void> {
    await this.saveSettings({ ...this.settings, machine: { ...this.settings.machine, projects } });
  }

  private async saveEntry(entry: ProjectEntry): Promise<void> {
    await this.saveProjects(this.settings.machine.projects.map((p) => (p.repo === entry.repo ? entry : p)));
  }

  async addProject(dir: string): Promise<{ repo: string }> {
    const { repo, trunk, problems } = await inspect((r) => this.loader.connect(r), { dir });
    if (!repo || !trunk) throw new Error(problems.join("；"));
    this.teams.init(repo, trunk);
    await this.saveProjects([...this.settings.machine.projects, { repo, dir, mode: "off", jobs: true, triage: true }]);
    return { repo };
  }

  async setProjectDir(repo: string, dir: string): Promise<void> {
    if (this.broken) throw new Error(this.broken);
    const entry = this.entry(repo);
    const local = await inspectDir(dir, repo);
    if (!local.ok) throw new Error(local.problem);
    this.loader.problems.delete(repo);
    if (entry.dir === dir) {
      this.o.changed?.();
      void this.tick();
      return;
    }
    await this.saveEntry({ ...entry, dir });
  }

  async setMode(repo: string, mode: ProjectEntry["mode"]): Promise<void> {
    const entry = this.entry(repo);
    if (mode === "on") {
      if (entry.issue === undefined) throw new Error("启用前要先有设置 Issue，在项目的“设置 Issue”里新建或填编号");
      const team = await this.readTeam(repo);
      if (team.status === "invalid") throw new Error(`团队设置有问题：${team.error}`);
      const { problems } = await inspect((r) => this.loader.connect(r), { dir: entry.dir, repo, issue: entry.issue, trunk: team.values.trunk });
      problems.push(...(await this.missingModels(team.values)));
      if (problems.length) throw new Error(`检查没通过，没有启用：${problems.join("；")}`);
    }
    await this.saveEntry({ ...entry, mode });
  }

  private async missingModels(team: Team): Promise<string[]> {
    const providers = await this.models();
    const used = [
      team.dev,
      ...activeReviewers(team).flatMap((r) => r.fallback ? [r, r.fallback] : [r]),
      ...(team.rework.enabled ? team.rework.rows.flatMap((r) => (r.session === "new" && r.agent !== "dev" ? [r.agent] : [])) : []),
      ...(team.triage.mode !== "off" ? [team.triage.agent, ...(team.triage.fallback ? [team.triage.fallback] : [])] : []),
    ];
    const known = new Set(providers.flatMap((p) => p.models.map((m) => `${p.value}/${m.value}`)));
    return [...new Set(used.map((a) => a.model))].filter((m) => !known.has(m)).map((m) => `本机没有模型 ${m}，先在开发流程里换一个`);
  }

  async createIssue(repo: string): Promise<{ issue: number }> {
    const entry = this.entry(repo);
    const issue = await createSettingsIssue(this.teams, this.loader.connect(repo), repo);
    await this.saveEntry({ ...entry, issue });
    return { issue };
  }

  async useIssue(repo: string, issue: number): Promise<void> {
    const entry = this.entry(repo);
    const { problems } = await inspect((r) => this.loader.connect(r), { dir: entry.dir, repo, issue });
    if (problems.length) throw new Error(problems.join("；"));
    await this.saveEntry({ ...entry, issue });
  }

  readTeam: Api["readTeam"] = async (repo) => this.teams.read(repo, this.entry(repo).issue, this.loader.connect(repo));

  saveTeam: Api["saveTeam"] = async (repo, revision, values) => {
    const result = await this.teams.save(repo, this.entry(repo).issue, this.loader.connect(repo), revision, values);
    if (result.status === "saved") void this.tick();
    return result;
  };

  // ---- 界面 ----

  async state(): Promise<DesktopState> {
    const worktreeCount = this.records.data.places.filter(
      (p) => p.id !== undefined && (this.livePlaceIds === undefined || this.livePlaceIds.has(p.id)),
    ).length;
    return {
      settings: this.settings,
      ...(this.broken && { broken: this.broken }),
      hostname: hostname(),
      tool: { connected: this.link !== undefined && this.toolError === undefined, ...(this.toolError !== undefined && { error: this.toolError }) },
      board: this.engine.board(),
      worktreeCount,
      problems: [...this.loader.problems].map(([repo, message]) => ({ repo, message })),
      log: this.recent.toReversed(),
    };
  }

  models: Api["models"] = async () => (await this.tool()).models();

  worktrees: Api["worktrees"] = async () => {
    const tool = await this.tool();
    const places = await tool.places();
    this.livePlaceIds = new Set(places.map((p) => p.id));
    const byId = new Map(places.map((p) => [p.id, p]));
    const board = this.engine.board();
    const boardKeys = new Set(board.cards.map((c) => `${c.repo}/${c.ref}`));
    const entries = this.records.data.places.flatMap((record) => {
      const place = record.id ? byId.get(record.id) : undefined;
      return place ? [{ record, place }] : [];
    });
    const items = await Promise.all(entries.map(({ record, place }) => this.describeWorktree(tool, record, place, boardKeys)));
    return items.sort(compareWorktrees);
  };

  removeWorktree: Api["removeWorktree"] = async (placeId) => {
    const run = this.worktreeOp.catch(() => {}).then(async () => {
      this.mutating++;
      try {
        await this.engine.idle();
        const tool = await this.tool();
        const places = await tool.places();
        this.livePlaceIds = new Set(places.map((p) => p.id));
        const place = places.find((p) => p.id === placeId);
        const record = this.records.data.places.find((r) => r.id === placeId);
        if (!place || !record) throw new Error("找不到这个工作区，可能已经被删除");

        const boardKeys = new Set(this.engine.board().cards.map((c) => `${c.repo}/${c.ref}`));
        const sessions = await tool.sessions(place.id);
        if (sessions.some((s) => s.running)) throw new Error("该工作区有正在运行的会话，不能删除");
        const item = await this.describeWorktree(tool, record, place, boardKeys);
        if (item.running) throw new Error("该工作区正在运行中，不能删除；如需清理请先在单子详情页暂停或停手");
        if (existsSync(place.dir) && (await new Git(place.dir).hasUncommitted())) {
          throw new Error("该工作区有未提交或未跟踪的改动，为避免丢失代码不能删除，请先提交或清理");
        }

        const head = existsSync(place.dir) ? await new Git(place.dir).head().catch(() => undefined) : undefined;
        await tool.archive(place.id);

        // 兜底确保本地分支一定保留，不因工具归档实现差异被删除
        const project = this.settings.machine.projects.find((p) => p.repo === record.project);
        if (project && head && existsSync(project.dir)) {
          await new Git(project.dir).ensureBranchAt(record.branch, head).catch((error) => {
            this.log(`${record.project} ${record.branch} 核验保留分支时出错：${messageOf(error)}`);
          });
        }

        const prefix = sentPrefixOf(record);
        this.records.forget(record, sessions.map((s) => s.id), prefix, { keepPaused: item.stage !== "ended" });
        this.livePlaceIds.delete(place.id);
        this.log(`已删除工作区 ${record.project} ${record.branch}（已保留分支）`);
        this.o.changed?.();
      } finally {
        this.mutating--;
        void this.tick();
      }
    });
    this.worktreeOp = run;
    await run;
  };

  /** 读取项目本地目录（供主进程文件选择器默认定位使用） */
  projectDir(repo: string): string {
    return this.entry(repo).dir;
  }

  /** 校验待打开目录属于本机已知项目或 Foreman 管理的 worktree，防止打开任意路径 */
  async isKnownFolder(dir: string): Promise<boolean> {
    const target = normalizePath(dir);
    if (!target) return false;
    if (this.settings.machine.projects.some((p) => normalizePath(p.dir) === target)) return true;
    if (!this.link) return false;
    const own = new Set(this.records.data.places.map((p) => p.id));
    const places = await this.link.tool.places().catch(() => []);
    return places.some((p) => own.has(p.id) && normalizePath(p.dir) === target);
  }

  private async describeWorktree(tool: Tool, record: PlaceRecord, place: Place, boardKeys: Set<string>): Promise<WorktreeItem> {
    const sessions = await tool.sessions(place.id).catch(() => []);
    const hasRunningSession = sessions.some((s) => s.running);
    const project = this.settings.machine.projects.find((p) => p.repo === record.project);
    let pushedHead: string | undefined;

    let kind: WorktreeItem["kind"] = "task";
    let title = record.branch;
    let number: number | undefined;
    let url: string | undefined;
    let pr: WorktreeItem["pr"];
    let stage: WorktreeStage = "unknown";
    let stageLabel = "未读到状态";
    let running = hasRunningSession;
    let beforeMergeable = true;
    let inBoard = false;

    if (record.ref) {
      kind = "task";
      number = Number(record.ref.split(":")[1]);
      const meta = this.engine.taskMeta(record.project, record.ref);
      inBoard = boardKeys.has(`${record.project}/${record.ref}`);
      title = meta?.title ?? `${record.ref.startsWith("pr:") ? "PR " : ""}#${number}`;
      url = meta?.url;
      if (meta?.pr) {
        pr = { number: meta.pr.number, url: meta.pr.url };
        pushedHead = meta.pr.head;
      }
      if (!meta) {
        stage = "unknown";
        stageLabel = project?.mode === "off" ? "项目已停用" : "未读到状态";
        running = hasRunningSession;
        beforeMergeable = true;
      } else if (meta.stage === "developing" || meta.stage === "checking" || meta.stage === "fixing") {
        if (meta.paused) {
          stage = "paused";
          stageLabel = "已暂停";
          running = hasRunningSession;
        } else {
          stage = "running";
          stageLabel = meta.stage === "developing" ? "开发中" : meta.stage === "checking" ? "检查中" : "修改中";
          running = true;
        }
        beforeMergeable = true;
      } else if (meta.stage === "blocked" || meta.stage === "failed") {
        stage = "attention";
        stageLabel = meta.stage === "blocked" ? "等答复" : "失败";
        running = hasRunningSession;
        beforeMergeable = true;
      } else if (meta.stage === "unclaimed") {
        stage = "queued";
        stageLabel = "排队中";
        running = hasRunningSession;
        beforeMergeable = true;
      } else if (meta.stage === "done") {
        stage = "done";
        stageLabel = "可以合并";
        running = hasRunningSession;
        beforeMergeable = false;
      } else if (meta.stage === "ended") {
        stage = "ended";
        stageLabel = "已结束";
        running = hasRunningSession;
        beforeMergeable = false;
      } else {
        stage = "off";
        stageLabel = "已停手";
        running = hasRunningSession;
        beforeMergeable = true;
      }
    } else if (record.run) {
      kind = "job";
      number = record.run.issue;
      title = record.run.name;
      stage = "running";
      stageLabel = "定时任务运行中";
      running = true;
      beforeMergeable = true;
    } else if (record.failedRun) {
      kind = "job";
      title = this.engine.jobName(record.project, record.failedRun.job) ?? record.failedRun.job;
      stage = "failed_kept";
      stageLabel = "定时任务失败保留";
      running = hasRunningSession;
      beforeMergeable = false;
    } else if (record.triage) {
      kind = "triage";
      number = record.triage.issue;
      title = record.triage.others?.length ? `批量分诊（共 ${record.triage.others.length + 1} 张）` : record.triage.title;
      stage = "running";
      stageLabel = "Bug 分诊中";
      running = true;
      beforeMergeable = true;
    } else if (record.failedTriage) {
      kind = "triage";
      number = record.failedTriage.issue;
      title = `#${record.failedTriage.issue} Bug 分诊`;
      stage = "failed_kept";
      stageLabel = "分诊失败保留";
      running = hasRunningSession;
      beforeMergeable = false;
    }

    let uncommitted = false;
    let unpushed = false;
    if (existsSync(place.dir)) {
      const git = new Git(place.dir);
      [uncommitted, unpushed] = await Promise.all([
        git.hasUncommitted().catch(() => false),
        git.hasUnpushed(record.branch, pushedHead).catch(() => false),
      ]);
    }

    return {
      id: place.id,
      repo: record.project,
      kind,
      ...(record.ref !== undefined && { ref: record.ref }),
      ...(number !== undefined && Number.isFinite(number) && { number }),
      title,
      ...(url !== undefined && { url }),
      ...(pr !== undefined && { pr }),
      branch: record.branch,
      dir: place.dir,
      stage,
      stageLabel,
      hasRunningSession,
      running,
      beforeMergeable,
      uncommitted,
      unpushed,
      sessions: sessions.length,
      ...(inBoard && { inBoard: true }),
    };
  }

  async sessionLink(session: string): Promise<string> {
    return (await this.tool()).link(session);
  }

  /** 工作区里最近在用的那个会话 */
  async workspaceLink(place: string): Promise<string> {
    const tool = await this.tool();
    const [latest] = (await tool.sessions(place)).sort((a, b) => b.updatedAt - a.updatedAt);
    if (!latest) throw new Error("里面还没有会话");
    return tool.link(latest.id);
  }

  command: Api["command"] = async (repo, ref, command) => {
    await this.engine.command(repo, ref, command);
    this.log(`${repo} ${ref} 界面操作：${command}`);
    void this.tick();
  };

  setTaskPaused: Api["setTaskPaused"] = async (repo, ref, paused) => {
    await this.engine.setTaskPaused(repo, ref, paused);
    this.log(`${repo} ${ref} ${paused ? "已暂停" : "已恢复"}`);
    this.o.changed?.();
    void this.tick();
  };

  resumeQuota: Api["resumeQuota"] = async (repo, ref, session) => {
    await this.engine.resumeQuota(repo, ref, session);
    this.log(`${repo} ${ref} 已发送继续，恢复限额会话 ${session}`);
    this.o.changed?.();
    void this.tick();
  };

  clearQuota: Api["clearQuota"] = async (account) => {
    this.engine.clearQuota(account);
    this.log(`已手动清除 ${account} 的限额冷却记录`);
    this.o.changed?.();
    void this.tick();
  };

  answer: Api["answer"] = async (repo, ref, text) => {
    await this.engine.answer(repo, ref, text);
    this.log(`${repo} ${ref} 已答复并继续`);
    void this.tick();
  };

  choose: Api["choose"] = (repo, ref, session) => this.engine.choose(repo, ref, session);
  runJob: Api["runJob"] = (repo, id) => this.engine.runJob(repo, id);
  refresh: Api["refresh"] = () => this.tick();

  private log(message: string): void {
    console.log(message);
    this.recent.push({ at: Date.now(), message });
    if (this.recent.length > LOG_LINES) this.recent.shift();
  }
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const KIND_ORDER: Record<WorktreeItem["kind"], number> = { task: 0, triage: 1, job: 2 };
const STAGE_ORDER: Record<WorktreeStage, number> = {
  done: 0,
  ended: 1,
  failed_kept: 2,
  attention: 3,
  paused: 4,
  off: 5,
  queued: 6,
  unknown: 7,
  running: 8,
};

function compareWorktrees(a: WorktreeItem, b: WorktreeItem): number {
  return (
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    STAGE_ORDER[a.stage] - STAGE_ORDER[b.stage] ||
    a.repo.localeCompare(b.repo) ||
    (b.number ?? 0) - (a.number ?? 0) ||
    a.branch.localeCompare(b.branch)
  );
}

function sentPrefixOf(record: PlaceRecord): string {
  const base = `foreman:${record.project}:`;
  if (record.ref) return `${base}${record.ref}/`;
  const run = record.run ?? record.failedRun;
  if (run) return `${base}job:${run.job}/${run.slot}`;
  const triage = record.triage ?? record.failedTriage;
  if (triage) return `${base}triage:${triage.issue}/${triage.triggerAt}`;
  return `${base}__none__/`;
}

function toolUrl(kind: DesktopSettings["tool"]): string {
  if (kind === "alma") return `http://127.0.0.1:${process.env["ALMA_PORT"] ?? 23001}`;
  const { listen } = JSON.parse(readFileSync(join(process.env["PASEO_HOME"] ?? join(homedir(), ".paseo"), "paseo.pid"), "utf8")) as { listen: string | null };
  if (!listen) throw new Error("Paseo 还没开始监听");
  return `ws://${listen.replace(/^(0\.0\.0\.0|\[::\])/, "127.0.0.1")}/ws`;
}

/** 首次运行时随机生成，不用会变的主机名 */
function machineId(dataDir: string): string {
  const file = join(dataDir, "machine-id");
  try {
    return readFileSync(file, "utf8").trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  const id = randomUUID();
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(file, id, { flag: "wx" });
  return id;
}
