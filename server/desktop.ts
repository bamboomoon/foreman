/** 客户端的后台：读设置、连编程工具、定时调度，给界面提供数据和操作。不依赖 Electron。 */
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { desktopSchema, type Api, type DesktopSettings, type DesktopState } from "../shared/desktop.ts";
import { firstError, type ProjectEntry, type Team } from "../shared/settings.ts";
import { createSettingsIssue, inspect } from "./admin.ts";
import { Engine } from "./engine.ts";
import type { Forge } from "./forge/forge.ts";
import { Records } from "./records.ts";
import { Loader, sessionsOn } from "./setup.ts";
import { TeamStore } from "./team.ts";
import { connect } from "./tools/connect.ts";
import type { Tool } from "./tools/tool.ts";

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

type Handlers = Omit<Api, "pickFolder" | "openExternal" | "openSession" | "openWorkspace" | "loginItem" | "setLoginItem">;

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
    if (this.stopped || this.broken) return;
    try {
      const tool = await this.tool();
      // 连不上就原地等，不认领，也不算失败
      await tool.places();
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
    return own.size ? (await tool.places()).map((p) => p.id).filter((id) => own.has(id)) : [];
  }

  private async unlink(): Promise<void> {
    const { link } = this;
    this.link = undefined;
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
      ...team.reviewers,
      ...team.reviewers.flatMap((r) => (r.fallback ? [r.fallback] : [])),
      ...(team.rework.enabled ? team.rework.rows.flatMap((r) => (r.session === "new" ? [r.agent] : [])) : []),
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
    return {
      settings: this.settings,
      ...(this.broken && { broken: this.broken }),
      hostname: hostname(),
      tool: { connected: this.link !== undefined && this.toolError === undefined, ...(this.toolError !== undefined && { error: this.toolError }) },
      board: this.engine.board(),
      problems: [...this.loader.problems].map(([repo, message]) => ({ repo, message })),
      log: this.recent.toReversed(),
    };
  }

  models: Api["models"] = async () => (await this.tool()).models();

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

function toolUrl(kind: DesktopSettings["tool"]): string {
  if (kind === "alma" || kind === "alma-herdr") return `http://127.0.0.1:${process.env["ALMA_PORT"] ?? 23001}`;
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
