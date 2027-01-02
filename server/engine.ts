import { cardOf, commandsOf, labelChange } from "./board.ts";
import type { Board, Command } from "../shared/board.ts";
import type { Job, PauseMode, TriageSettings } from "../shared/settings.ts";
import { decide, holdsSlot, stageOf, type Stage } from "./flow.ts";
import type { Forge, Snapshot } from "./forge/forge.ts";
import { isOurs } from "./forge/markers.ts";
import { fixName, noteText, stopText } from "./forge/texts.ts";
import { lastReport } from "./history.ts";
import { progressOf, winners } from "./journal.ts";
import type { Action, FlowSettings, Local, Ref, Task, Time } from "./model.ts";
import { currentClaim, currentPr } from "./ownership.ts";
import { Periodic } from "./periodic.ts";
import { basePrompt, devPrompt, resultPrompt, reviewPrompt, reworkPrompt, tidyPrompt, verdictPrompt, type PromptContext } from "./prompts.ts";
import { plan } from "./scheduler.ts";
import type { Launch, Observed, Sessions } from "./sessions/sessions.ts";
import { TriageRunner } from "./triage.ts";

export interface Developer {
  agent: FlowSettings["dev"];
  timeout: Time;
  prompt?: string;
}

export interface Project {
  developers?: { active: string; legacy: Developer; versions: Map<string, Developer> };
  reviewScope?: "incremental" | "full";
  repo: string;
  trunk: string;
  /** 设置页里改过的提示词，没改的用默认 */
  prompts: { dev?: string; rework?: string; reviewers: Record<string, string>; reviewerFallbacks?: Record<string, string> };
  /** 本机在这个项目里同时做几张单 */
  limit?: number;
  /** 只记录打算做什么，什么都不写 */
  dryRun: boolean;
  pause: PauseMode;
  settings: FlowSettings;
  triage?: TriageSettings;
  /** 本机参不参与 Bug 自动分诊 */
  joinTriage?: boolean;
  jobs: Job[];
  /** 本机参不参与抢定时任务 */
  joinJobs: boolean;
  forge: Forge;
  sessions: Sessions;
}

/** 一轮开始时的设置，这一轮里不变 */
export interface Setup {
  machine: { id: string; name: string };
  /** 本机合计同时做几张单 */
  total?: number;
  pause: PauseMode;
  projects: Project[];
  /** 有启用的项目没读到设置 */
  incomplete: boolean;
}

export interface EngineOptions {
  load(): Promise<Setup>;
  log(message: string): void;
  /** 认领后等多久再看谁赢 */
  claimWait?: Time;
  /** 单独暂停的单子对应的认领轮次 */
  pausedRound?(key: string): number | undefined;
  setPaused?(key: string, round: number | undefined): void;
  /** 清除某个提供方的限额冷却记录 */
  clearQuota?(account: string): void;
}

/** 一轮里同一张单最多走几步，防止事实不收敛时停不下来 */
const MAX_STEPS = 20;
const CLAIM_WAIT: Time = 3000;

interface Item {
  project: Project;
  ref: Ref;
  snapshot: Snapshot;
  observed: Observed;
  /** 只读试跑时，启用后会做什么，给面板看 */
  intent?: string;
}

interface ReadResult {
  project: Project;
  items: Item[];
  /** 每张单都读到了 */
  complete: boolean;
  /** 单子的列表读到了 */
  listed: boolean;
  error?: string;
}

/** 读取 → 计算 → 执行。做什么由 flow 和 scheduler 决定，这里只照做。 */
export class Engine {
  private readonly o: EngineOptions;
  /** 每张单的进度记录至少有这么长；读到更短的是旧数据 */
  private readonly written = new Map<string, number>();
  /** 只读试跑时每张单上次的打算，没变就不重复记 */
  private readonly plans = new Map<string, string>();
  private planning = new Map<string, string[]>();
  /** 只读试跑的项目最近一次读得怎么样 */
  private readonly trials = new Map<string, { readAt?: number; error?: string }>();
  private setup?: Setup;
  /** 每张单最近一次读到的样子，给面板看 */
  private readonly seen = new Map<string, Item>();
  private readAt = 0;
  private running?: Promise<void>;
  private again = false;

  /** 答复已经发出、标签还没打上的单，重试时不再发一遍 */
  private readonly answered = new Map<string, string>();
  /** 没传持久化时存在内存里 */
  private readonly pausedTasks = new Map<string, number>();

  private readonly periodic: Periodic;
  private readonly triage: TriageRunner;

  constructor(options: EngineOptions) {
    this.o = options;
    this.periodic = new Periodic({ log: options.log, now: Date.now, wait: () => this.claimed() });
    this.triage = new TriageRunner({ log: options.log, now: Date.now, wait: () => this.claimed() });
  }

  /** 正在跑时再调用，会在跑完后补一轮 */
  tick(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = this.loop().finally(() => delete this.running);
    return this.running;
  }

  /** 没读全的项目留着上次看到的单，免得面板上一闪一闪 */
  private remember(setup: Setup, results: ReadResult[]): void {
    for (const [key, item] of this.seen) {
      const result = results.find((r) => r.project.repo === item.project.repo);
      if (!result || result.complete) this.seen.delete(key);
      else item.project = result.project;
    }
    for (const { items } of results) for (const item of items) this.seen.set(keyOf(item), item);
    if (setup.projects.length) this.readAt = Date.now();
    for (const { project, listed, error } of results) {
      const readAt = listed ? Date.now() : this.trials.get(project.repo)?.readAt;
      if (project.dryRun) this.trials.set(project.repo, { ...(readAt !== undefined && { readAt }), ...(error && { error }) });
      else this.trials.delete(project.repo);
    }
    for (const repo of this.trials.keys()) if (!setup.projects.some((p) => p.repo === repo)) this.trials.delete(repo);
  }

  board(now = Date.now()): Board {
    if (!this.setup) return { readAt: 0, used: 0, projects: [], cards: [], jobs: [], quotas: [] };
    const { machine, total, pause, projects } = this.setup;
    const items = [...this.seen.values()];
    const mine = items.filter((i) => !i.project.dryRun && currentClaim(i.snapshot.task)?.machine === machine.id && holdsSlot(i.snapshot.task));
    const quotas = Object.entries(quotaOf(items))
      .filter(([, until]) => until > now)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([account, until]) => ({ account, until }));
    return {
      readAt: this.readAt,
      used: mine.length,
      ...(total !== undefined && { total }),
      projects: projects.map((p) => ({
        repo: p.repo, pause: p.pause, used: mine.filter((i) => i.project === p).length, ...(p.limit !== undefined && { limit: p.limit }),
        ...(p.dryRun && { trial: this.trials.get(p.repo) ?? {} }),
      })),
      cards: items.flatMap((item) => {
        const activeTriage = item.snapshot.task.issue ? this.triage.viewOf(item.project.repo, Number(item.ref.split(":")[1])) : undefined;
        return cardOf({ ...item, ...(activeTriage && { activeTriage }) }, {
          machine: machine.id,
          machineName: machine.name,
          now,
          paused: pause === "all" || item.project.pause === "all",
          draining: pause === "drain" ? "machine" : item.project.pause === "drain" ? "project" : undefined,
          taskPaused: this.isTaskPaused(item),
        }) ?? [];
      }),
      jobs: this.periodic.cards(projects, now),
      quotas,
    };
  }

  /** 读取单子最近一次同步到的基础信息和流程阶段（只读，供工作区管理使用） */
  taskMeta(repo: string, ref: Ref): { title: string; url: string; pr?: { number: number; url: string; head: string }; stage: Stage; paused: boolean } | undefined {
    const item = this.seen.get(`${repo}/${ref}`);
    if (!item) return undefined;
    const { task, title, url, prUrl } = item.snapshot;
    const pr = currentPr(task);
    return {
      title,
      url,
      ...(pr && prUrl && { pr: { number: pr.number, url: prUrl, head: pr.head } }),
      stage: stageOf(task),
      paused: this.isTaskPaused(item),
    };
  }

  /** 读取定时任务配置名称（只读，供工作区管理使用） */
  jobName(repo: string, id: string): string | undefined {
    return this.setup?.projects.find((p) => p.repo === repo)?.jobs.find((j) => j.id === id)?.name;
  }

  private pausedRoundOf(key: string): number | undefined {
    return this.o.pausedRound ? this.o.pausedRound(key) : this.pausedTasks.get(key);
  }

  private savePaused(key: string, round: number | undefined): void {
    if (this.o.setPaused) this.o.setPaused(key, round);
    else if (round === undefined) this.pausedTasks.delete(key);
    else this.pausedTasks.set(key, round);
  }

  private isTaskPaused(item: Item): boolean {
    const claim = currentClaim(item.snapshot.task);
    if (!claim || claim.machine !== this.setup?.machine.id) return false;
    const stage = stageOf(item.snapshot.task);
    if (stage !== "developing" && stage !== "checking" && stage !== "fixing") return false;
    return this.pausedRoundOf(keyOf(item)) === claim.round;
  }

  /** 按单子暂停或恢复正在进行的单子（仅限本机归属） */
  async setTaskPaused(repo: string, ref: Ref, paused: boolean): Promise<void> {
    const project = this.projectOf(repo);
    const item = await this.read(project, ref);
    if (!item) throw new Error("读取不到这张单，稍后再试");
    this.seen.set(keyOf(item), item);
    if (!paused) {
      this.savePaused(keyOf(item), undefined);
      return;
    }
    const claim = currentClaim(item.snapshot.task);
    const stage = stageOf(item.snapshot.task);
    const working = stage === "developing" || stage === "checking" || stage === "fixing";
    if (!claim || claim.machine !== this.setup!.machine.id || !working) {
      throw new Error("这张单现在不能暂停，看一下最新状态再操作");
    }
    this.savePaused(keyOf(item), claim.round);
  }

  /** 手动向因额度用完而停住的单个会话发送“继续”（仅限本机归属） */
  async resumeQuota(repo: string, ref: Ref, session: string): Promise<void> {
    const project = this.projectOf(repo);
    const activeTriage = ref.startsWith("issue:") ? this.triage.viewOf(repo, Number(ref.split(":")[1])) : undefined;
    if (activeTriage?.quota && activeTriage.sessionId === session) {
      await project.sessions.resume(session);
      await this.look(project, ref);
      return;
    }
    const item = await this.read(project, ref);
    if (!item) throw new Error("读取不到这张单，稍后再试");
    this.seen.set(keyOf(item), item);
    const claim = currentClaim(item.snapshot.task);
    const stage = stageOf(item.snapshot.task);
    const working = stage === "developing" || stage === "checking" || stage === "fixing";
    const target = item.observed.local.sessions.find((s) => s.id === session && s.state === "quota" && s.turns.length > 0);
    if (!claim || claim.machine !== this.setup!.machine.id || !working || this.isTaskPaused(item) || !target) {
      throw new Error("这个会话现在没有因额度用完而停住，看一下最新状态再操作");
    }
    await project.sessions.resume(target.id);
    await this.look(project, ref);
  }

  /** 手动清除某个提供方（账号）的限额冷却，适用于已切换账号或额度提前恢复 */
  clearQuota(account: string): void {
    this.o.clearQuota?.(account);
    for (const item of this.seen.values()) delete item.observed.quota[account];
  }

  /** 面板上的按钮，等同于人改标签 */
  async command(repo: string, ref: Ref, command: Command): Promise<void> {
    const project = this.projectOf(repo);
    const { task } = await project.forge.read(ref);
    if (!commandsOf(task).includes(command)) throw new Error("这张单刚刚变了，看一下最新状态再操作");
    const issueNum = Number(ref.split(":")[1]);
    if (command === "close") await project.forge.closeIssue(issueNum);
    else {
      if (command === "retriage") {
        const last = task.triage?.at(-1);
        const at = String(Math.max(Date.now(), (last?.triggerAt ?? 0) + 1, (last?.at ?? 0) + 1));
        await project.forge.note(issueNum, "retriage", at, "已请求重新进行 Bug 自动分诊。");
      }
      const { target, add, remove } = labelChange(task, command);
      await project.forge.label(target === "issue" ? issueNum : task.pr!.number, add, remove);
    }
    await this.look(project, ref);
  }

  /** 把人的答复发成评论，再让单子继续 */
  async answer(repo: string, ref: Ref, text: string): Promise<void> {
    const body = text.trim();
    if (!body) throw new Error("还没写答复");
    // 这个开头的评论会被当成程序写的，会话读不到
    if (isOurs(body)) throw new Error("答复不能以 <!-- foreman: 开头");
    const project = this.projectOf(repo);
    const { task } = await project.forge.read(ref);
    const stage = stageOf(task);
    if ((stage !== "blocked" && stage !== "failed") || !commandsOf(task).includes("continue")) throw new Error("这张单刚刚变了，看一下最新状态再操作");
    const { target, add, remove } = labelChange(task, "continue");
    const number = target === "issue" ? Number(ref.split(":")[1]) : task.pr!.number;
    const key = `${repo}/${ref}`;
    if (this.answered.get(key) !== body) {
      await project.forge.comment(number, body);
      this.answered.set(key, body);
    }
    await project.forge.label(number, add, remove);
    this.answered.delete(key);
    await this.look(project, ref);
  }

  async choose(repo: string, ref: Ref, session: string): Promise<void> {
    const project = this.projectOf(repo);
    await project.sessions.choose(session);
    await this.look(project, ref);
  }

  private projectOf(repo: string): Project {
    const project = this.setup?.projects.find((p) => p.repo === repo);
    if (!project) throw new Error(`${repo} 没有启用`);
    if (project.dryRun) throw new Error(`${repo} 是只读试跑，不能操作`);
    return project;
  }

  private async look(project: Project, ref: Ref): Promise<void> {
    const item = await this.read(project, ref);
    if (item) this.seen.set(keyOf(item), item);
  }

  /** 等正在跑的这一轮结束，不再补 */
  async idle(): Promise<void> {
    this.again = false;
    await this.running?.catch(() => {});
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      await this.round();
    } while (this.again);
  }

  private async round(): Promise<void> {
    const setup = (this.setup = await this.o.load());
    this.planning = new Map();
    const results = await Promise.all(setup.projects.map(async (project): Promise<ReadResult> => ({ project, ...(await this.readProject(project)) })));
    const items = results.flatMap((r) => r.items);
    this.remember(setup, results);
    const granted = new Set<string>();
    // 有单没读到就算不准名额，这一轮不接新单
    const live = results.filter((r) => !r.project.dryRun);
    if (!setup.incomplete && live.every((r) => r.complete)) await this.allocate(live.flatMap((r) => r.items), granted);
    // 试跑的项目各算各的，不占真正的名额
    for (const r of results) if (r.project.dryRun && r.complete) await this.allocate(r.items, granted);
    await each(items, 4, (item) => this.guard(item, () => this.advance(item, granted.has(keyOf(item)), items)));
    this.reportPlans();
    await each(setup.projects, 4, async (project) => {
      if (project.triage) {
        try {
          await this.triage.round(
            {
              repo: project.repo,
              trunk: project.trunk,
              dryRun: project.dryRun,
              pause: project.pause,
              triage: project.triage,
              joinTriage: project.joinTriage ?? true,
              settings: project.settings,
              forge: project.forge,
              sessions: project.sessions,
            },
            { machine: setup.machine, pause: setup.pause, quota: quotaOf(items) },
          );
        } catch (error) {
          this.o.log(`${project.repo} Bug 自动分诊失败：${messageOf(error)}`);
        }
      }
      try {
        await this.periodic.round(project, { machine: setup.machine, pause: setup.pause });
      } catch (error) {
        this.o.log(`${project.repo} 定时任务读取失败：${messageOf(error)}`);
      }
    });
  }

  async runJob(repo: string, id: string): Promise<void> {
    await this.periodic.runNow(this.projectOf(repo), { machine: this.setup!.machine, pause: this.setup!.pause }, id);
  }

  private reportPlans(): void {
    for (const key of this.plans.keys()) if (!this.planning.has(key)) this.plans.delete(key);
    for (const [key, messages] of this.planning) {
      const text = messages.join("；");
      if (this.plans.get(key) === text) continue;
      this.plans.set(key, text);
      this.o.log(`[只读] ${text}`);
    }
  }

  private async readProject(project: Project): Promise<Omit<ReadResult, "project">> {
    try {
      // 只读试跑不更新本地仓库
      if (!project.dryRun) await project.sessions.refresh();
      const refs = [...new Set([...(await project.forge.list()), ...(await project.sessions.refs())])];
      const items: Item[] = [];
      let complete = true;
      const failed: string[] = [];
      await each(refs, 4, async (ref) => {
        try {
          const item = await this.read(project, ref);
          if (item) items.push(item);
          else complete = false;
        } catch (error) {
          complete = false;
          failed.push(`#${ref.split(":")[1]} 没读到：${messageOf(error)}`);
          this.o.log(`${project.repo} ${ref} 读取失败：${messageOf(error)}`);
        }
      });
      return { items, complete, listed: true, ...(failed.length && { error: failed.join("；") }) };
    } catch (error) {
      this.o.log(`${project.repo} 读取失败：${messageOf(error)}`);
      return { items: [], complete: false, listed: false, error: messageOf(error) };
    }
  }

  private async read(project: Project, ref: Ref): Promise<Item | undefined> {
    const snapshot = await project.forge.read(ref);
    if (snapshot.task.journal.length < (this.written.get(`${project.repo}/${ref}`) ?? 0)) return undefined;
    return { project, ref, snapshot, observed: await project.sessions.read(snapshot) };
  }

  private async allocate(items: Item[], granted: Set<string>): Promise<void> {
    const { machine, total, pause, projects } = this.setup!;
    // 不同项目的编号会重复，计算名额时用带仓库的编号
    const tasks = items.map((item) => ({ ...item.snapshot.task, ref: keyOf(item) }));
    const perProject = Object.fromEntries(projects.map((p) => [p.repo, p.limit]));
    const pausedProjects = new Set(projects.filter((p) => p.pause !== "off").map((p) => p.repo));
    const { grants, claims } = plan(tasks, machine.id, {
      perProject,
      ...(total !== undefined && { total }),
      ...(pause !== "off" && { paused: true }),
      ...(pausedProjects.size > 0 && { pausedProjects }),
    });
    for (const ref of grants) granted.add(ref);
    const claimed: Item[] = [];
    for (const { ref, offer } of claims) {
      const item = items.find((i) => keyOf(i) === ref)!;
      this.say(item, `认领第 ${offer.round} 轮`);
      if (item.project.dryRun) {
        item.intent = "领下这张单，开始做";
        continue;
      }
      await this.guard(item, async () => {
        const version = offer.fresh && item.project.developers?.active;
        await item.project.forge.claim(item.ref, machine, version ? { ...offer, developerVersion: version } : offer);
        claimed.push(item);
      });
    }
    if (!claimed.length) return;
    await this.claimed();
    for (const item of claimed) {
      await this.guard(item, async () => {
        const fresh = await this.read(item.project, item.ref);
        if (fresh) Object.assign(item, fresh);
      });
    }
  }

  /** 认领后等别的机器的评论也能读到，再看谁赢 */
  private claimed(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, this.o.claimWait ?? CLAIM_WAIT));
  }

  private developer({ project, snapshot }: Pick<Item, "project" | "snapshot">): Developer | undefined {
    const { developers } = project;
    if (!developers || currentClaim(snapshot.task)?.machine !== this.setup!.machine.id) return;
    const first = winners(snapshot.task.claims).findLast((c) => c.fresh);
    if (!first) return;
    if (!first.developerVersion) return developers.legacy;
    const dev = developers.versions.get(first.developerVersion);
    if (!dev) throw new Error("找不到认领时的开发者配置，请检查团队设置历史");
    return dev;
  }

  /** 一步一步往前走，直到没事可做，或者要等 */
  private async advance(item: Item, granted: boolean, all: Item[]): Promise<void> {
    let before = "";
    for (let step = 0; step < MAX_STEPS; step++) {
      const { project, snapshot, observed } = item;
      const taskPaused = this.isTaskPaused(item);
      if (!taskPaused && this.pausedRoundOf(keyOf(item)) !== undefined) this.savePaused(keyOf(item), undefined);
      const dev = this.developer(item);
      const actions = decide(snapshot.task, observed.local, {
        machine: this.setup!.machine.id,
        now: Date.now(),
        settings: dev ? { ...project.settings, dev: dev.agent, timeouts: { ...project.settings.timeouts, dev: dev.timeout } } : project.settings,
        granted,
        paused: this.setup!.pause === "all" || project.pause === "all",
        taskPaused,
        quota: quotaOf(all),
      });
      const planned = JSON.stringify(actions);
      // 和上一步一样，说明平台还没反映出来，下一轮再看
      if (!actions.length || planned === before) return;
      before = planned;
      for (const action of actions) {
        this.say(item, describe(action));
        if (project.dryRun) continue;
        if (!(await this.allowed(item, action))) return;
        await this.perform(item, action);
      }
      if (project.dryRun) {
        item.intent = intentOf(actions, snapshot.task);
        return;
      }
      const next = await this.read(project, item.ref);
      if (!next) return;
      Object.assign(item, next);
    }
    this.say(item, `连续走了 ${MAX_STEPS} 步还没停，下一轮再继续`);
  }

  /** 除了停会话，每个动作前都重新核对归属；启动或续接前也核对是否刚被暂停 */
  private async allowed(item: Item, action: Action): Promise<boolean> {
    if (action.type === "stop") return true;
    if ((action.type === "start" || action.type === "send" || action.type === "resume") && this.isTaskPaused(item)) return false;
    const { project, ref, snapshot } = item;
    const owner = await project.forge.owner(ref);
    if (owner === undefined && !currentClaim(snapshot.task)) return action.type === "note";
    return owner === this.setup!.machine.id;
  }

  private async perform(item: Item, action: Action): Promise<void> {
    const { project: { forge, sessions }, ref, snapshot, observed: { local } } = item;
    const { task } = snapshot;
    const pr = task.pr?.number;
    const issue = task.issue ? Number(ref.split(":")[1]) : undefined;
    const numberOf = (target: "issue" | "pr") => (target === "issue" ? issue! : pr!);
    switch (action.type) {
      case "label":
        return forge.label(numberOf(action.target), action.add, action.remove);
      case "note":
        return forge.note(numberOf(action.target), action.key, action.value, noteText(action.key, action.value));
      case "append": {
        const { entry } = action;
        const round = currentClaim(task)!.round;
        const id = `${round}/${task.journal.length}`;
        // 先留言再记录：中途崩溃时重来一遍，同一个 key 不会发两条
        if (entry.type === "stop") {
          const report = lastReport(local);
          const body = stopText(entry.reason, { hasPr: pr !== undefined, machine: this.setup!.machine.name, workspace: `#${ref.split(":")[1]} ${snapshot.title}`, ...(report && { report }) });
          await forge.note((issue ?? pr)!, `stop:${id}`, entry.reason, body);
        }
        if (entry.type === "rework-end") {
          const report = reportOf(local, `${ref}/${round}/rework/${progressOf(task).epoch}/${progressOf(task).reworks.length}/`);
          const title =
            entry.result === "declined"
              ? "回应：无需修改"
              : entry.result === "updated"
                ? "回应：已处理（无代码提交）"
                : entry.result === "resolved"
                  ? "回应：问题已解决"
                  : "回应：已修改";
          if (report) await forge.note(pr!, `reply:${id}`, entry.result, `**${title}**\n\n${report}`, { forSessions: true });
        }
        await forge.append(ref, pr, entry, round);
        this.written.set(keyOf(item), task.journal.length + 1);
        return;
      }
      case "verdict": {
        const { verdict } = action;
        const title = `## ${verdict.recheck === undefined ? "审核" : "复审"} · ${verdict.reviewer} · ${verdict.pass ? "通过" : "不通过"}`;
        return forge.verdict(pr!, verdict, `${title}\n\n提交 ${verdict.head}\n\n${verdictReport(local, verdict.reviewer, verdict.head) ?? ""}`);
      }
      case "retarget":
        return forge.retarget(pr!, item.project.trunk);
      case "prepare-base":
        return sessions.prepareBase(snapshot);
      case "start": {
        const { type: _type, prompt, ...launch } = action;
        const title = titleOf(action.key, task, action.reviewer);
        return sessions.start(snapshot, { ...launch, title, ...this.message(item, prompt, false, action) });
      }
      case "send": {
        const session = local.sessions.find((s) => s.id === action.session) ?? {};
        return sessions.send(snapshot, action.session, action.key, this.message(item, action.prompt, true, { ...session, key: action.key }).text);
      }
      case "resume":
        return sessions.resume(action.session);
      case "stop":
        return sessions.stop(action.session, action.reason);
      case "discard-reviews":
        return sessions.discard(snapshot, action.sessions, task.pr!.head);
      case "archive":
        return sessions.archive(snapshot);
    }
  }

  private message(
    item: Item,
    prompt: Extract<Action, { type: "start" }>["prompt"],
    resuming: boolean,
    { head, reviewer, key }: { head?: string; reviewer?: string; key?: string },
  ): Pick<Launch, "text" | "delta"> {
    const { project, snapshot, observed } = item;
    const c: PromptContext = {
      repo: project.repo,
      words: project.forge.words,
      trunk: project.trunk,
      snapshot,
      resuming,
      ...(observed.base && { base: observed.base }),
    };
    const { reworks } = progressOf(snapshot.task);
    const { prompts } = project;
    switch (prompt) {
      case "base": return { text: basePrompt(c) };
      case "dev": {
        const dev = this.developer(item);
        return { text: devPrompt(c, dev ? dev.prompt : prompts.dev) };
      }
      case "rework": return { text: reworkPrompt(c, { cause: reworks.at(-1)!.cause, attempt: reworks.length }, prompts.rework) };
      case "review":
      case "recheck":
      case "recheck-meta": {
        const isFallback = key?.split("/")[7] === "fallback";
        const template = (isFallback ? prompts.reviewerFallbacks?.[reviewer!] : undefined) ?? prompts.reviewers[reviewer!];
        const pr = snapshot.task.pr!;
        const prior = pr.verdicts.findLast((v) => v.reviewer === reviewer && v.head !== head);
        const recheck = prompt === "recheck-meta" ? "updated" : prompt === "recheck" ? "declined" : false;
        const options = { head: head!, recheck, stacked: pr.stacked, priorReview: prior?.pass === false } as const;
        if (!prior || recheck || project.reviewScope === "full") return { text: reviewPrompt(c, options, template) };
        return {
          text: reviewPrompt(c, { ...options, deltaFrom: prior.head }, template),
          delta: { from: prior.head, fullText: reviewPrompt(c, { ...options, unavailable: true }, template) },
        };
      }
      case "tidy": return { text: tidyPrompt(c) };
      case "verdict": return { text: verdictPrompt(head!) };
      case "result": return { text: resultPrompt() };
    }
  }

  private async guard(item: Item, work: () => Promise<void>): Promise<void> {
    try {
      await work();
    } catch (error) {
      this.say(item, `出错，下一轮再试：${messageOf(error)}`);
    }
  }

  private say(item: Item, message: string): void {
    const { repo, dryRun } = item.project;
    const line = `${repo} ${item.ref} ${message}`;
    if (!dryRun) return this.o.log(line);
    const plan = this.planning.get(keyOf(item));
    if (plan) plan.push(message);
    else this.planning.set(keyOf(item), [line]);
  }
}

const keyOf = (item: Item) => `${item.project.repo}/${item.ref}`;

/** 同一个账号的额度，所有单一起算 */
function quotaOf(items: Item[]): Record<string, Time> {
  const quota: Record<string, Time> = {};
  for (const { observed } of items) {
    for (const [account, until] of Object.entries(observed.quota)) quota[account] = Math.max(quota[account] ?? 0, until);
  }
  return quota;
}
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

function describe(action: Action): string {
  switch (action.type) {
    case "start": {
      const reason = action.fallbackReason === "quota" ? "，主模型额度用完自动切换备用" : action.fallbackReason === "failed" ? "，主模型执行失败自动切换备用" : "";
      return `开会话 ${action.key}（${action.agent.model}${reason}）`;
    }
    case "send": return `续接会话 ${action.key}`;
    case "resume": return "向限额停住的会话发送继续";
    case "label": return `标签 ${action.target} ${[...action.add.map((l) => `+${l}`), ...action.remove.map((l) => `-${l}`)].join(" ")}`;
    case "append": return `记录 ${JSON.stringify(action.entry)}`;
    default: return JSON.stringify(action);
  }
}

/** 只读试跑时给人看的打算：开会话最要紧，没有才说别的 */
function intentOf(actions: Action[], task: Task): string {
  const work = actions.flatMap((a) => {
    if (a.type === "start") {
      const reason = a.fallbackReason === "quota" ? "，主模型额度用完切换备用" : a.fallbackReason === "failed" ? "，主模型失败切换备用" : "";
      return [`开会话：${titleOf(a.key, task, a.reviewer)}（${a.agent.model}${reason}）`];
    }
    return a.type === "send" ? [`接着原来的会话：${titleOf(a.key, task)}`] : [];
  });
  if (work.length) return work.join("；");
  const has = (type: Action["type"]) => actions.some((a) => a.type === type);
  if (has("resume")) return "向限额停住的会话发送继续";
  if (has("archive")) return "归档工作区";
  if (has("prepare-base")) return "准备工作区";
  if (has("stop")) return "停掉会话";
  return "更新标签和进度记录";
}

/** key 形如 issue:7/1/review/0/<head>/first/甲/0 */
function titleOf(key: string, task: Task, reviewer?: string): string {
  const [, , step, , head] = key.split("/");
  if (step === "review") return `审核 · ${reviewer} · ${head!.slice(0, 7)}`;
  if (step === "rework") return fixName(progressOf(task).reworks, (n) => ` ${n}`);
  return step === "base" ? "合并前置" : "开发";
}

function reportOf(local: Local, prefix: string): string | undefined {
  return local.sessions.flatMap((s) => s.turns).findLast((t) => t.key.startsWith(prefix) && t.report)?.report;
}

function verdictReport(local: Local, reviewer: string, head: string): string | undefined {
  const turns = local.sessions.filter((s) => s.reviewer === reviewer).sort((a, b) => a.startedAt - b.startedAt).flatMap((s) => s.turns);
  return turns.findLast((t) => t.outcome?.kind === "verdict" && t.outcome.head === head)?.report;
}

async function each<T>(items: T[], limit: number, work: (item: T) => Promise<void>): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: limit }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item);
  }));
}
