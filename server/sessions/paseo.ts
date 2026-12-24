import type { PaseoAgent, PaseoApi, PaseoWorkspace, PaseoWorkspaceHandle } from "@getpaseo/client";
import type { Snapshot } from "../forge/forge.ts";
import { Git } from "../git.ts";
import type { Agent, Ref, Session, Time } from "../model.ts";
import { currentClaim } from "../ownership.ts";
import type { Launch, LocalRun, Observed, RunMark, Sessions } from "./sessions.ts";
import { readTranscript, type Entry } from "./transcript.ts";

/** 记在 Paseo 工作区上的 */
interface TaskMark { project: string; ref: Ref; branch: string }
interface BaseMark { target: string; heads: { branch: string; commit: string }[]; ready: boolean }
/** 记在 Paseo 会话上的 */
interface SessionMark { role: Session["role"]; account: string; reviewer?: string; head?: string }

const TASK = "foreman.task";
const BASE = "foreman.base";
const SESSION = "foreman.session";
const STOP = "foreman.stopAt";
const DISCARDED = "foreman.discarded";
const CHOSEN = "foreman.chosenAt";
const RUN = "foreman.run";
const SETTLED = "foreman.settled";

/**
 * 会话的事实全部从 Paseo 读，本地不另存。
 * 程序的消息编号都带前缀，没有这个前缀的消息就是人发的。
 */
export class PaseoSessions implements Sessions {
  private readonly paseo: PaseoApi;
  private readonly project: string;
  private readonly trunk: string;
  private readonly repo: Git;
  private readonly prefix: string;
  private readonly transcripts = new Map<string, { version: string; entries: Entry[] }>();

  constructor(paseo: PaseoApi, project: { repo: string; trunk: string; dir: string }) {
    this.paseo = paseo;
    this.project = project.repo;
    this.trunk = project.trunk;
    this.repo = new Git(project.dir);
    this.prefix = `foreman:${project.repo}:`;
  }

  async refresh(): Promise<void> {
    await this.repo.fetch();
  }

  // ---- 读 ----

  async refs(): Promise<Ref[]> {
    return [...new Set((await this.workspaces()).map((w) => mark<TaskMark>(w, TASK)!.ref))];
  }

  async read(snapshot: Snapshot): Promise<Observed> {
    const all = await this.workspaces(snapshot.task.ref);
    const current = all.find((w) => mark<TaskMark>(w, TASK)!.branch === snapshot.branch);
    const agents = (await Promise.all(all.map(async (w) => (await this.agents(w.id)).map((agent) => ({ agent, current: w === current }))))).flat();
    const quota: Record<string, Time> = {};
    const sessions: Session[] = [];
    for (const { agent, current } of agents) {
      const { session, quotaUntil } = await this.session(agent);
      // 上一轮的工作区只关心还在跑的会话
      if (!current && session.state === "ended") continue;
      const account = mark<SessionMark>(agent, SESSION)?.account;
      if (account && quotaUntil !== undefined) quota[account] = Math.max(quota[account] ?? 0, quotaUntil);
      sessions.push(session);
    }
    if (!current) return { local: { sessions }, quota };
    const view = {
      workspaceId: current.id,
      sessions: Object.fromEntries(agents.map(({ agent }) => [agent.id, { title: agent.title ?? "会话", model: `${agent.provider}/${agent.model ?? "默认"}` }])),
    };

    const git = new Git(current.workspaceDirectory);
    const base = mark<BaseMark>(current, BASE);
    const clean = await git.isClean(snapshot.branch, snapshot.task.pr?.head);
    if (!base) return { local: { sessions, workspace: { clean, base: "missing" } }, quota, view };
    const unmerged = base.ready ? [] : await this.unmerged(git, base);
    if (!base.ready && !unmerged.length) await this.paseo.workspaces.ref(current).setMetadata({ [BASE]: { ...base, ready: true } });
    return {
      local: { sessions, workspace: { clean, base: unmerged.length ? "conflict" : "ready" } },
      base: { target: base.target, unmerged },
      quota,
      view,
    };
  }

  /** 每个前置都必须已经在工作分支里，也在 PR 要指向的分支里 */
  private async unmerged(git: Git, { target, heads }: BaseMark): Promise<string[]> {
    const targetHead = await git.remoteHead(target);
    const missing: string[] = [];
    for (const { branch, commit } of heads) {
      const ok = (await git.contains("HEAD", commit)) && targetHead !== undefined && (await git.contains(targetHead, commit));
      if (!ok) missing.push(branch);
    }
    return missing;
  }

  private async workspaces(ref?: Ref): Promise<PaseoWorkspace[]> {
    const all = await pages((page) => this.paseo.workspaces.list({ includeBackground: true, page }));
    return all.filter((w) => {
      const task = mark<TaskMark>(w, TASK);
      return task?.project === this.project && (ref === undefined || task.ref === ref);
    });
  }

  private async agents(workspaceId: string): Promise<PaseoAgent[]> {
    // 子代理算在上级会话里：它没跑完时上级一直是运行中
    const filter = { workspaceId, includeArchived: true, excludeSubagents: true };
    const entries = await pages((page) => this.paseo.agents.list({ filter, includeBackground: true, page }));
    return entries.map((e) => e.agent);
  }

  private async session(agent: PaseoAgent): Promise<{ session: Session; quotaUntil?: Time }> {
    const own = mark<SessionMark>(agent, SESSION);
    const running = !agent.archivedAt && (agent.status === "running" || agent.status === "initializing" || (agent.waitingOn ?? 0) > 0 || agent.pendingPermissions.length > 0);
    const entries = await this.entries(agent, running);
    const stopRequestedAt = agent.metadata?.[STOP] as Time | undefined;
    const role = own?.role ?? "writer";
    const { quotaUntil, ...facts } = readTranscript({
      entries,
      role,
      settled: !running,
      updatedAt: Date.parse(agent.updatedAt),
      discarded: agent.metadata?.[DISCARDED] === true,
      keyOf: (id) => (id.startsWith(this.prefix) ? id.slice(this.prefix.length) : undefined),
      ...(own?.head !== undefined && { head: own.head }),
      ...(agent.status === "error" && { error: agent.lastError ?? "" }),
      ...(stopRequestedAt !== undefined && { stopRequestedAt }),
    });
    const createdAt = Date.parse(agent.createdAt);
    const chosenAt = agent.metadata?.[CHOSEN] as Time | undefined;
    const lastMessageAt = entries.findLast((e) => e.type === "message")?.at ?? createdAt;
    // 停过之后又派了新活，那次停止就不算了
    const stopped = stopRequestedAt !== undefined && stopRequestedAt >= lastMessageAt;
    const session: Session = {
      id: agent.id,
      role,
      state: running ? "running" : quotaUntil !== undefined && !stopped ? "quota" : "ended",
      startedAt: createdAt,
      // 停下之后 updatedAt 会因为别的原因变，不能算活动
      lastActivityAt: Math.max(entries.at(-1)?.at ?? createdAt, running ? Date.parse(agent.updatedAt) : 0),
      ...facts,
      ...(own?.reviewer !== undefined && { reviewer: own.reviewer }),
      ...(own?.head !== undefined && { head: own.head }),
      ...(stopped && { stopRequestedAt }),
      ...(chosenAt !== undefined && { chosenAt }),
    };
    return { session, ...(quotaUntil !== undefined && { quotaUntil }) };
  }

  private async entries(agent: PaseoAgent, running: boolean): Promise<Entry[]> {
    const version = `${agent.updatedAt}/${agent.status}`;
    const cached = this.transcripts.get(agent.id);
    if (!running && cached?.version === version) return cached.entries;
    const { timeline } = this.paseo.agents.ref(agent.id);
    let page = await timeline.refetch({ direction: "tail", limit: 200, projection: "projected" });
    const raw = [...page.entries];
    while (page.hasOlder && page.startCursor) {
      page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 200, projection: "projected" });
      raw.unshift(...page.entries);
    }
    if (page.error) throw new Error(`读不到会话记录：${page.error}`);
    const entries = raw.map(({ item, timestamp }): Entry => {
      const at = Date.parse(timestamp);
      if (item.type === "user_message") return { at, type: "message", ...(item.clientMessageId !== undefined && { id: item.clientMessageId }) };
      if (item.type === "assistant_message") return { at, type: "reply", text: item.text };
      if (item.type === "error") return { at, type: "error", text: item.message };
      return { at, type: "other" };
    });
    this.transcripts.set(agent.id, { version, entries });
    return entries;
  }

  // ---- 写 ----

  async prepareBase(snapshot: Snapshot): Promise<void> {
    const { upstream, branch } = snapshot;
    const pushed = await this.repo.remoteHead(branch);
    const target = upstream.length === 0 ? this.trunk : upstream.length === 1 ? upstream[0]!.branch : `${branch}-base`;
    // 分支已经有进度，是接手别的机器的：前置当时核对过，不再重合
    const heads = pushed ? [] : upstream.map(({ branch, commit }) => ({ branch, commit }));
    if (heads.length > 1) {
      await this.repo.integrate(target, this.trunk, heads);
      await this.repo.fetch();
    }
    const base: BaseMark = { target, heads, ready: false };
    const workspace = await this.workspace(snapshot, pushed ? undefined : target);
    await workspace.setMetadata({ [BASE]: { ...base } });
  }

  /** 这张单的工作区，没有就建。from 是新分支的起点，不给就检出已有的分支。 */
  private async workspace(snapshot: Snapshot, from?: string): Promise<PaseoWorkspaceHandle> {
    const { task, branch, title } = snapshot;
    const existing = (await this.workspaces(task.ref)).find((w) => mark<TaskMark>(w, TASK)!.branch === branch);
    if (existing) return this.paseo.workspaces.ref(existing);
    const taskMark: TaskMark = { project: this.project, ref: task.ref, branch };
    return this.paseo.workspaces.create({
      idempotencyKey: `${this.prefix}${task.ref}/${currentClaim(task)!.round}/workspace`,
      title: `#${task.ref.split(":")[1]} ${title}`,
      metadata: { [TASK]: { ...taskMark } },
      source: from === undefined
        ? { kind: "worktree", cwd: this.repo.dir, action: "checkout", refName: branch }
        : { kind: "worktree", cwd: this.repo.dir, action: "branch-off", refName: `origin/${from}`, branchName: branch },
    });
  }

  /** 派活之前带上别人推到分支上的提交 */
  private async synced(snapshot: Snapshot): Promise<{ workspace: PaseoWorkspaceHandle; git: Git }> {
    const workspace = await this.workspace(snapshot);
    const dir = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory;
    if (!dir) throw new Error("Paseo 没有给出工作区目录");
    const git = new Git(dir);
    await git.sync(snapshot.branch, "sync");
    return { workspace, git };
  }

  async start(snapshot: Snapshot, launch: Launch): Promise<void> {
    const { workspace, git } = await this.synced(snapshot);
    if (launch.head !== undefined && (await git.head()) !== launch.head) throw new Error(`工作树还没停在待审提交 ${launch.head.slice(0, 7)}，下一轮再试`);
    const { agent } = launch;
    const sessionMark: SessionMark = {
      role: launch.role,
      account: agent.account,
      ...(launch.reviewer !== undefined && { reviewer: launch.reviewer }),
      ...(launch.head !== undefined && { head: launch.head }),
    };
    await this.launch(workspace, launch, sessionMark);
  }

  private async launch(workspace: PaseoWorkspaceHandle, { key, agent, title, text }: Pick<Launch, "key" | "agent" | "title" | "text">, sessionMark: SessionMark): Promise<void> {
    const id = this.prefix + key;
    await workspace.agents.create({
      idempotencyKey: id,
      clientMessageId: id,
      title,
      metadata: { [SESSION]: { ...sessionMark } },
      config: { provider: agent.model, ...(agent.mode && { modeId: agent.mode }), ...(agent.thinking && { thinkingOptionId: agent.thinking }) },
      prompt: text,
    });
  }

  async send(snapshot: Snapshot, session: string, key: string, text: string): Promise<void> {
    await this.synced(snapshot);
    await this.paseo.agents.ref(session).send(text, { messageId: this.prefix + key });
  }

  async stop(session: string): Promise<void> {
    const agent = this.paseo.agents.ref(session);
    await agent.setMetadata({ [STOP]: Date.now() });
    // Paseo 没有公开的“停止”，重新打开会话会中断正在跑的这一轮
    await agent.reload();
  }

  async choose(session: string): Promise<void> {
    await this.paseo.agents.ref(session).setMetadata({ [CHOSEN]: Date.now() });
  }

  async discard(snapshot: Snapshot, sessions: string[], head: string): Promise<void> {
    for (const id of sessions) await this.paseo.agents.ref(id).setMetadata({ [DISCARDED]: true });
    const { git } = await this.synced(snapshot);
    await git.moveTo(head, "review");
  }

  async archive(snapshot: Snapshot): Promise<void> {
    await this.archiveWorkspace(await this.workspace(snapshot));
  }

  private async archiveWorkspace(workspace: PaseoWorkspaceHandle): Promise<void> {
    const result = await workspace.archive();
    if (!result.archivedAt) throw new Error(`Paseo 没有归档：${result.error ?? result.warnings?.map((w) => JSON.stringify(w)).join("；") ?? "原因不明"}`);
  }

  // ---- 定时任务 ----

  async trunkHead(): Promise<string> {
    const head = await this.repo.remoteHead(this.trunk);
    if (!head) throw new Error(`远端没有 ${this.trunk} 分支`);
    return head;
  }

  async runs(): Promise<LocalRun[]> {
    const all = await pages((page) => this.paseo.workspaces.list({ includeBackground: true, page }));
    const own = all.filter((w) => mark<{ project: string }>(w, RUN)?.project === this.project && !w.metadata?.[SETTLED]);
    return Promise.all(own.map(async (w): Promise<LocalRun> => {
      const { project: _project, branch, ...run } = mark<RunMark & { project: string; branch: string }>(w, RUN)!;
      // 人可能在同一个工作区里另开会话，只看程序开的那个
      const agent = (await this.agents(w.id)).find((a) => mark<SessionMark>(a, SESSION));
      return {
        mark: run,
        workspaceId: w.id,
        clean: await new Git(w.workspaceDirectory).isClean(branch),
        ...(agent && { session: (await this.session(agent)).session }),
      };
    }));
  }

  async startRun(run: RunMark, branch: string, launch: { agent: Agent; title: string; text: string }): Promise<void> {
    const key = `job:${run.job}/${run.slot}`;
    const workspace = await this.paseo.workspaces.create({
      idempotencyKey: `${this.prefix}${key}/workspace`,
      title: launch.title,
      metadata: { [RUN]: { ...run, project: this.project, branch } },
      source: { kind: "worktree", cwd: this.repo.dir, action: "branch-off", refName: `origin/${this.trunk}`, branchName: branch },
    });
    await this.launch(workspace, { key, ...launch }, { role: "writer", account: launch.agent.account });
  }

  async settleRun({ workspaceId, clean }: LocalRun): Promise<void> {
    const workspace = this.paseo.workspaces.ref(workspaceId);
    if (clean) await this.archiveWorkspace(workspace);
    else await workspace.setMetadata({ [SETTLED]: true });
  }
}

function mark<T>(from: { metadata?: Record<string, unknown> | null | undefined }, key: string): T | undefined {
  return from.metadata?.[key] as T | undefined;
}

async function pages<T>(load: (page: { limit: number; cursor?: string }) => Promise<{ entries: T[]; pageInfo: { nextCursor: string | null; hasMore: boolean } }>): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | undefined;
  do {
    const { entries, pageInfo } = await load({ limit: 200, ...(cursor && { cursor }) });
    all.push(...entries);
    cursor = pageInfo.hasMore ? (pageInfo.nextCursor ?? undefined) : undefined;
  } while (cursor);
  return all;
}
