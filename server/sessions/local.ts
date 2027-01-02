import { randomUUID } from "node:crypto";
import type { Snapshot } from "../forge/forge.ts";
import { roleOf } from "../flow.ts";
import { Git } from "../git.ts";
import type { Agent, Ref, Session, Time } from "../model.ts";
import { currentClaim } from "../ownership.ts";
import type { BaseRecord, PlaceRecord, Records } from "../records.ts";
import type { Place, Tool, ToolSession } from "../tools/tool.ts";
import { runPostCreateScript } from "./hook.ts";
import type { Launch, LocalRun, LocalTriage, Observed, RunMark, Sessions, TriageMark } from "./sessions.ts";
import { readTranscript, type Entry } from "./transcript.ts";

interface Found { record: PlaceRecord; place: Place }

/**
 * 把编程工具里的会话和单子对上。
 * 程序的消息编号都带前缀，编号里有单号、步骤和次数；没有这个前缀的消息就是人发的。
 */
export class LocalSessions implements Sessions {
  private readonly tool: Tool;
  private readonly records: Records;
  private readonly project: string;
  private readonly trunk: string;
  private readonly repo: Git;
  private readonly prefix: string;
  private readonly postCreateScript?: string;
  private readonly postCreateTimeoutMs?: number;
  private readonly log?: (message: string) => void;
  private readonly transcripts = new Map<string, { version: string; entries: Entry[] }>();

  constructor(
    tool: Tool,
    records: Records,
    project: { repo: string; trunk: string; dir: string; postCreateScript?: string; postCreateTimeoutMs?: number; log?: (message: string) => void },
  ) {
    this.tool = tool;
    this.records = records;
    this.project = project.repo;
    this.trunk = project.trunk;
    this.repo = new Git(project.dir);
    this.prefix = `foreman:${project.repo}:`;
    if (project.postCreateScript !== undefined) this.postCreateScript = project.postCreateScript;
    if (project.postCreateTimeoutMs !== undefined) this.postCreateTimeoutMs = project.postCreateTimeoutMs;
    if (project.log !== undefined) this.log = project.log;
  }

  async refresh(): Promise<void> {
    await this.repo.fetch();
    await this.recover();
  }

  // ---- 读 ----

  async refs(): Promise<Ref[]> {
    return [...new Set((await this.found()).flatMap(({ record }) => record.ref ?? []))];
  }

  async read(snapshot: Snapshot): Promise<Observed> {
    const { ref, pr } = snapshot.task;
    const all = await this.placesOf(ref);
    const current = all.find((f) => f.record.branch === snapshot.branch);
    const listed = (await Promise.all(all.map(async (f) => (await this.tool.sessions(f.place.id)).map((tool) => ({ tool, current: f === current }))))).flat();
    const quota: Record<string, Time> = {};
    const sessions: Session[] = [];
    for (const { tool, current } of listed) {
      const { session, account, quotaUntil } = await this.session(tool);
      // 上一轮的工作区只关心还在跑的会话
      if (!current && session.state === "ended") continue;
      if (account && quotaUntil !== undefined) quota[account] = Math.max(quota[account] ?? 0, quotaUntil);
      sessions.push(session);
    }
    if (!current) return { local: { sessions }, quota };
    const { record, place } = current;
    const view = { workspaceId: place.id, sessions: Object.fromEntries(listed.map(({ tool }) => [tool.id, { title: tool.title, model: tool.model, turns: this.turnTimes(tool) }])) };

    const git = new Git(place.dir);
    const clean = await git.isClean(snapshot.branch, pr?.head);
    const { base } = record;
    if (!base) return { local: { sessions, workspace: { clean, base: "missing" } }, quota, view };
    const unmerged = base.ready ? [] : await this.unmerged(git, base);
    if (!base.ready && !unmerged.length) {
      base.ready = true;
      this.records.save();
    }
    return {
      local: { sessions, workspace: { clean, base: unmerged.length ? "conflict" : "ready" } },
      base: { target: base.target, unmerged },
      quota,
      view,
    };
  }

  /** 每个前置都必须已经在工作分支里，也在 PR 要指向的分支里 */
  private async unmerged(git: Git, { target, heads }: BaseRecord): Promise<string[]> {
    const targetHead = await git.remoteHead(target);
    const missing: string[] = [];
    for (const { branch, commit } of heads) {
      const ok = (await git.contains("HEAD", commit)) && targetHead !== undefined && (await git.contains(targetHead, commit));
      if (!ok) missing.push(branch);
    }
    return missing;
  }

  /** 有记录、工具里也还在的工作区 */
  private async found(): Promise<Found[]> {
    const places = await this.tool.places();
    return this.records.data.places.flatMap((record) => {
      const place = record.project === this.project && places.find((p) => p.id === record.id);
      return place ? [{ record, place }] : [];
    });
  }

  private async placesOf(ref: Ref): Promise<Found[]> {
    return (await this.found()).filter((f) => f.record.ref === ref);
  }

  /**
   * 本机记录丢了，或第一次用：把程序以前建的工作区认回来，每个项目只做一次。
   * 里面有程序派过的活才算，人自己开的不碰。
   */
  private async recover(): Promise<void> {
    const { scanned, places } = this.records.data;
    if (scanned.includes(this.project)) return;
    const found: PlaceRecord[] = [];
    for (const { id, dir } of await this.tool.places()) {
      const git = new Git(dir);
      if (places.some((r) => r.id === id) || !(await git.sharesRepo(this.repo))) continue;
      const branch = await git.branch();
      if (!branch) continue;
      for (const session of await this.tool.sessions(id)) {
        const ref = firstKey(await this.entries(session), (m) => this.keyOf(m))?.split("/")[0];
        if (!ref || ref.startsWith("job:") || ref.startsWith("triage:")) continue;
        found.push({ project: this.project, branch, id, ref });
        break;
      }
    }
    places.push(...found);
    scanned.push(this.project);
    this.records.save();
  }

  private keyOf(id: string): string | undefined {
    return id.startsWith(this.prefix) ? id.slice(this.prefix.length) : undefined;
  }

  private async session(tool: ToolSession): Promise<{ session: Session; account?: string; quotaUntil?: Time }> {
    const { running, createdAt } = tool;
    const { stopAt, pausedAt, chosenAt, discarded, key: recorded } = this.records.session(tool.id);
    const entries = await this.entries(tool);
    const key = recorded ?? firstKey(entries, (id) => this.keyOf(id));
    const { role, reviewer, head } = key === undefined ? { role: "writer" as const } : roleOf(key);
    const account = key === undefined ? undefined : this.records.data.sent[this.prefix + key]?.account;
    const { quotaUntil, quotaAt, ...facts } = readTranscript({
      entries,
      role,
      settled: !running,
      updatedAt: tool.updatedAt,
      discarded: discarded === true,
      keyOf: (id) => this.keyOf(id),
      ...(head !== undefined && { head }),
      ...(tool.error !== undefined && { error: tool.error }),
      ...(stopAt !== undefined && { stopRequestedAt: stopAt }),
      ...(pausedAt !== undefined && { pausedAt }),
    });
    const lastMessageAt = entries.findLast((e) => e.type === "message")?.at ?? createdAt;
    // 停过之后又派了新活，那次停止就不算了
    const stopped = stopAt !== undefined && stopAt >= lastMessageAt;
    const state = running ? "running" : quotaUntil !== undefined && !stopped ? "quota" : "ended";
    const clearedAt = account === undefined ? undefined : this.records.quotaClearedAt(account);
    const activeQuotaUntil = quotaUntil !== undefined && (clearedAt === undefined || (quotaAt ?? 0) > clearedAt) ? quotaUntil : undefined;
    const session: Session = {
      id: tool.id,
      role,
      state,
      startedAt: createdAt,
      // 停下之后 updatedAt 会因为别的原因变，不能算活动
      lastActivityAt: Math.max(entries.at(-1)?.at ?? createdAt, running ? tool.updatedAt : 0),
      ...facts,
      ...(state === "quota" && quotaUntil !== undefined && { quotaUntil }),
      ...(reviewer !== undefined && { reviewer }),
      ...(head !== undefined && { head }),
      ...(stopped && { stopRequestedAt: stopAt }),
      ...(chosenAt !== undefined && { chosenAt }),
    };
    return { session, ...(account !== undefined && { account }), ...(activeQuotaUntil !== undefined && { quotaUntil: activeQuotaUntil }) };
  }

  /** 只用来显示，取刚读过的记录 */
  private turnTimes(tool: ToolSession): Record<string, { at: Time; endedAt?: Time; fallback?: "quota" | "failed" }> {
    const times: Record<string, { at: Time; endedAt?: Time; fallback?: "quota" | "failed" }> = {};
    let last: { at: Time; endedAt?: Time; fallback?: "quota" | "failed" } | undefined;
    for (const e of this.transcripts.get(tool.id)?.entries ?? []) {
      const key = e.type === "message" && e.id !== undefined ? this.keyOf(e.id) : undefined;
      if (key !== undefined) {
        const fallback = this.records.data.sent[this.prefix + key]?.fallback;
        times[key] = last = { at: e.at, ...(fallback !== undefined && { fallback }) };
      } else if (last) last.endedAt = e.at;
    }
    if (tool.running && last) delete last.endedAt;
    return times;
  }

  private async entries({ id, version, running }: ToolSession): Promise<Entry[]> {
    const cached = this.transcripts.get(id);
    if (!running && cached?.version === version) return cached.entries;
    const entries = await this.tool.entries(id);
    this.transcripts.set(id, { version, entries });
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
    const { record } = await this.workspace(snapshot, pushed ? undefined : target);
    record.base = { target, heads, ready: false };
    this.records.save();
  }

  /** 这张单的工作区，没有就建。from 是新分支的起点，不给就检出已有的分支。 */
  private async workspace(snapshot: Snapshot, from?: string): Promise<Found> {
    const { task, branch, title } = snapshot;
    const existing = (await this.placesOf(task.ref)).find((f) => f.record.branch === branch);
    if (existing) return existing;
    return this.open(
      { project: this.project, ref: task.ref, branch },
      { key: `${task.ref}/${currentClaim(task)!.round}/workspace`, title: `#${task.ref.split(":")[1]} ${title}`, ...(from !== undefined && { from }) },
    );
  }

  /** 先记再建；建好后核对，工具给错了分支或起点就不开工 */
  private async open(record: PlaceRecord, { key, title, from }: { key: string; title: string; from?: string }): Promise<Found> {
    const { places } = this.records.data;
    // 工具里已经没有的，和上次没建完的，都从头来
    for (const old of places.filter((r) => r.project === record.project && r.branch === record.branch)) places.splice(places.indexOf(old), 1);
    places.push(record);
    this.records.save();

    const start = from === undefined ? undefined : await this.repo.remoteHead(from);
    if (from !== undefined && !start) throw new Error(`远端没有 ${from} 分支`);
    const beforeIds = new Set((await this.tool.places()).map((p) => p.id));
    const place = await this.tool.open({
      key: this.prefix + key,
      repoDir: this.repo.dir,
      branch: record.branch,
      title,
      ...(from !== undefined && { from: `origin/${from}` }),
    });
    const git = new Git(place.dir);
    const branch = await git.branch();
    if (branch !== record.branch) throw new Error(`工作区停在 ${branch ?? "没有分支的提交"} 上，应该是 ${record.branch}，先不开工`);
    if (start && !(await git.contains("HEAD", start))) throw new Error(`工作区不是从 ${from} 的最新提交开始的，先不开工`);
    record.id = place.id;
    this.records.save();
    if (!beforeIds.has(place.id) && this.postCreateScript?.trim()) {
      await runPostCreateScript(
        this.postCreateScript,
        {
          worktreeDir: place.dir,
          repoDir: this.repo.dir,
          repo: this.project,
          branch: record.branch,
          ...(record.ref !== undefined && { ref: record.ref }),
        },
        {
          ...(this.postCreateTimeoutMs !== undefined && { timeoutMs: this.postCreateTimeoutMs }),
          ...(this.log !== undefined && { log: this.log }),
        },
      );
    }
    return { record, place };
  }

  /** 派活之前带上别人推到分支上的提交 */
  private async synced(snapshot: Snapshot): Promise<{ place: Place; git: Git }> {
    const { place } = await this.workspace(snapshot);
    const git = new Git(place.dir);
    await git.sync(snapshot.branch, "sync");
    return { place, git };
  }

  async start(snapshot: Snapshot, launch: Launch): Promise<void> {
    const { place, git } = await this.synced(snapshot);
    if (launch.head !== undefined && (await git.head()) !== launch.head) throw new Error(`工作树还没停在待审提交 ${launch.head.slice(0, 7)}，下一轮再试`);
    const { delta, head } = launch;
    if (delta && head && (!/^[0-9a-f]{40,64}$/.test(delta.from) || !(await git.contains(head, delta.from)))) {
      return this.launch(place, { ...launch, text: delta.fullText });
    }
    await this.launch(place, launch);
  }

  private async launch(place: Place, { key, agent, title, text, fallbackReason }: Pick<Launch, "key" | "agent" | "title" | "text" | "fallbackReason">): Promise<void> {
    const id = this.prefix + key;
    const prev = this.records.data.sent[id];
    let started: string | undefined;
    if (prev) {
      // 上次派到一半：可能已经开出来了，只是没等到答复
      const existing = await this.tool.sessions(place.id);
      for (const s of existing) {
        if (has(await this.tool.entries(s.id), id)) {
          started = s.id;
          break;
        }
      }
      if (started === undefined) {
        const ghost = existing.find((s) => s.id === prev.session || this.records.session(s.id).key === key);
        if (ghost) throw new Error(`会话 ${ghost.id} 已经为 ${key} 启动过，但会话记录里读不到消息编号，已阻止重复启动`);
      }
    }
    this.records.data.sent[id] = { account: agent.account, ...(fallbackReason !== undefined && { fallback: fallbackReason }) };
    this.records.save();
    const session = started ?? (await this.tool.start(place.id, { id, agent, title, text }));
    this.records.data.sent[id] = { ...this.records.data.sent[id], session };
    this.records.setSession(session, { key });
  }

  private async dispatch(session: string, key: string, text: string): Promise<void> {
    const id = this.prefix + key;
    const prev = this.records.data.sent[id];
    if (prev) {
      if (has(await this.tool.entries(session), id)) return;
      if (prev.session === session) throw new Error(`会话 ${session} 已经发送过 ${key}，但会话记录里读不到消息编号，已阻止重复发送`);
    }
    this.records.data.sent[id] = {};
    this.records.save();
    await this.tool.send(session, id, text);
    this.records.data.sent[id] = { ...this.records.data.sent[id], session };
    this.records.save();
  }

  async send(snapshot: Snapshot, session: string, key: string, text: string): Promise<void> {
    await this.synced(snapshot);
    await this.dispatch(session, key, text);
  }

  async resume(session: string): Promise<void> {
    await this.tool.send(session, `resume:${randomUUID()}`, "继续");
  }

  async stop(session: string, reason?: "paused"): Promise<void> {
    const now = Date.now();
    this.records.setSession(session, { stopAt: now, pausedAt: reason === "paused" ? now : undefined });
    await this.tool.stop(session);
  }

  async choose(session: string): Promise<void> {
    this.records.setSession(session, { chosenAt: Date.now() });
  }

  async discard(snapshot: Snapshot, sessions: string[], head: string): Promise<void> {
    for (const id of sessions) this.records.setSession(id, { discarded: true });
    const { git } = await this.synced(snapshot);
    await git.moveTo(head, "review");
  }

  async archive(snapshot: Snapshot): Promise<void> {
    const found = (await this.placesOf(snapshot.task.ref)).find((f) => f.record.branch === snapshot.branch);
    if (found) await this.close(found, `${snapshot.task.ref}/`);
  }

  private async close({ record, place }: Found, keys: string): Promise<void> {
    const sessions = await this.tool.sessions(place.id);
    await this.tool.archive(place.id);
    this.records.forget(record, sessions.map((s) => s.id), this.prefix + keys);
  }

  // ---- 定时任务 ----

  async trunkHead(): Promise<string> {
    const head = await this.repo.remoteHead(this.trunk);
    if (!head) throw new Error(`远端没有 ${this.trunk} 分支`);
    return head;
  }

  async runs(): Promise<LocalRun[]> {
    const own = (await this.found()).filter((f) => f.record.run);
    return Promise.all(own.map(async ({ record, place }): Promise<LocalRun> => {
      const run = record.run!;
      // 人可能在同一个工作区里另开会话，只看程序开的那个
      const sessions = await Promise.all((await this.tool.sessions(place.id)).map(async (tool) => (await this.session(tool)).session));
      const session = sessions.find((s) => s.turns.some((t) => t.key === runKey(run)));
      return { mark: run, workspaceId: place.id, clean: await new Git(place.dir).isClean(record.branch), ...(session && { session }) };
    }));
  }

  async failedRuns(): Promise<Record<string, { slot: Time; workspaceId: string; sessionId?: string }>> {
    const kept = (await this.found()).filter((f) => f.record.failedRun);
    const result: Record<string, { slot: Time; workspaceId: string; sessionId?: string }> = {};
    for (const { record, place } of kept) {
      const failed = record.failedRun!;
      if (result[failed.job] && result[failed.job]!.slot >= failed.slot) continue;
      result[failed.job] = { slot: failed.slot, workspaceId: place.id, ...(failed.sessionId && { sessionId: failed.sessionId }) };
    }
    return result;
  }

  async startRun(run: RunMark, branch: string, launch: { agent: Agent; title: string; text: string }): Promise<void> {
    await this.cleanupFailedRuns(run.job);
    const key = runKey(run);
    const existing = (await this.found()).find((f) => f.record.branch === branch);
    const { place } = existing ?? (await this.open({ project: this.project, branch, run }, { key: `${key}/workspace`, title: launch.title, from: this.trunk }));
    await this.launch(place, { key, ...launch });
  }

  async sendRun(session: string, key: string, text: string): Promise<void> {
    await this.dispatch(session, key, text);
  }

  async settleRun({ mark, workspaceId, session, clean }: LocalRun, options?: { keep?: boolean }): Promise<void> {
    const found = (await this.found()).find((f) => f.place.id === workspaceId);
    if (!found) return;
    const prefix = this.prefix + runKey(mark);
    if (options?.keep) {
      delete found.record.run;
      found.record.failedRun = { job: mark.job, slot: mark.slot, ...(session?.id && { sessionId: session.id }) };
      for (const id of Object.keys(this.records.data.sent)) if (id.startsWith(prefix)) delete this.records.data.sent[id];
      this.records.save();
      return;
    }
    if (clean) await this.close(found, runKey(mark));
    // 留给人处理，程序不再管
    else this.records.forget(found.record, [], prefix);
  }

  /** 下一次启动该任务前，把上次失败留下的干净工作区自动归档清理 */
  private async cleanupFailedRuns(job: string): Promise<void> {
    const places = await this.tool.places();
    const stale = this.records.data.places.filter((r) => r.project === this.project && r.failedRun?.job === job);
    for (const record of stale) {
      const place = places.find((p) => p.id === record.id);
      const prefix = `${this.prefix}job:${job}/${record.failedRun!.slot}`;
      if (!place) {
        this.records.forget(record, [], prefix);
        continue;
      }
      if (await new Git(place.dir).isClean(record.branch)) {
        await this.close({ record, place }, `job:${job}/${record.failedRun!.slot}`);
      } else {
        delete record.failedRun;
        this.records.save();
      }
    }
  }

  // ---- Bug 自动分诊 ----

  async triages(): Promise<LocalTriage[]> {
    const own = (await this.found()).filter((f) => f.record.triage);
    return Promise.all(own.map(async ({ record, place }): Promise<LocalTriage> => {
      const mark = record.triage!;
      const listed = await this.tool.sessions(place.id);
      const quota: Record<string, Time> = {};
      const sessions: Session[] = [];
      for (const tool of listed) {
        const { session, account, quotaUntil } = await this.session(tool);
        if (account && quotaUntil !== undefined) quota[account] = Math.max(quota[account] ?? 0, quotaUntil);
        if (session.turns.some((t) => t.key.startsWith(`${triageKey(mark)}/`))) sessions.push(session);
      }
      const view = { sessions: Object.fromEntries(listed.map((tool) => [tool.id, { title: tool.title, model: tool.model }])) };
      return { mark, workspaceId: place.id, sessions, quota, clean: await new Git(place.dir).isClean(record.branch), view };
    }));
  }

  private async triagePlace(mark: TriageMark, branch: string): Promise<Found> {
    const existing = (await this.found()).find((f) => f.record.branch === branch && f.record.triage?.triggerAt === mark.triggerAt);
    if (existing) return existing;
    await this.cleanupFailedTriages();
    const title = mark.others?.length ? `分诊 ${mark.others.length + 1} 张 · #${mark.issue} 等` : `#${mark.issue} 分诊 ${mark.title}`;
    return this.open({ project: this.project, branch, triage: mark }, { key: `${triageKey(mark)}/workspace`, title, from: this.trunk });
  }

  async prepareTriage(mark: TriageMark, branch: string): Promise<void> {
    await this.triagePlace(mark, branch);
  }

  async startTriage(
    mark: TriageMark,
    branch: string,
    launch: { key: string; agent: Agent; title: string; text: string; fallbackReason?: "quota" | "failed" },
  ): Promise<void> {
    const { place } = await this.triagePlace(mark, branch);
    await this.launch(place, launch);
  }

  async sendTriage(session: string, key: string, text: string): Promise<void> {
    await this.dispatch(session, key, text);
  }

  async settleTriage({ mark, workspaceId, sessions, clean }: LocalTriage, options?: { keep?: boolean }): Promise<void> {
    const found = (await this.found()).find((f) => f.place.id === workspaceId);
    if (!found) return;
    const prefix = this.prefix + triageKey(mark);
    if (options?.keep) {
      delete found.record.triage;
      const last = sessions.at(-1);
      found.record.failedTriage = { issue: mark.issue, triggerAt: mark.triggerAt, ...(last?.id && { sessionId: last.id }) };
      for (const id of Object.keys(this.records.data.sent)) if (id.startsWith(prefix)) delete this.records.data.sent[id];
      this.records.save();
      return;
    }
    if (clean) await this.close(found, triageKey(mark));
    else this.records.forget(found.record, [], prefix);
  }

  /** 下一次启动分诊前，把上次失败留下的干净分诊工作区自动归档清理 */
  private async cleanupFailedTriages(): Promise<void> {
    const places = await this.tool.places();
    const stale = this.records.data.places.filter((r) => r.project === this.project && r.failedTriage);
    for (const record of stale) {
      const place = places.find((p) => p.id === record.id);
      const { issue, triggerAt } = record.failedTriage!;
      const prefix = `${this.prefix}triage:${issue}/${triggerAt}`;
      if (!place) {
        this.records.forget(record, [], prefix);
        continue;
      }
      if (await new Git(place.dir).isClean(record.branch)) {
        await this.close({ record, place }, `triage:${issue}/${triggerAt}`);
      } else {
        delete record.failedTriage;
        this.records.save();
      }
    }
  }
}

const runKey = (run: RunMark) => `job:${run.job}/${run.slot}`;
const triageKey = (mark: TriageMark) => `triage:${mark.issue}/${mark.triggerAt}`;
const has = (entries: Entry[], id: string) => entries.some((e) => e.type === "message" && e.id === id);

function firstKey(entries: Entry[], keyOf: (id: string) => string | undefined): string | undefined {
  for (const e of entries) {
    const key = e.type === "message" && e.id !== undefined ? keyOf(e.id) : undefined;
    if (key !== undefined) return key;
  }
  return undefined;
}
