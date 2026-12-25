import type { PaseoApi } from "@getpaseo/client";
import { providersOf, type Provider } from "../../shared/models.ts";
import type { Agent } from "../model.ts";
import type { Entry } from "../sessions/transcript.ts";
import type { Place, PlaceRequest, Tool, ToolSession } from "./tool.ts";

export class PaseoTool implements Tool {
  private readonly paseo: PaseoApi;

  constructor(paseo: PaseoApi) {
    this.paseo = paseo;
  }

  async models(): Promise<Provider[]> {
    return providersOf(await this.paseo.providers.snapshot());
  }

  link(): string {
    return "paseo://";
  }

  async places(): Promise<Place[]> {
    const all = await pages((page) => this.paseo.workspaces.list({ includeBackground: true, page }));
    return all.map((w) => ({ id: w.id, dir: w.workspaceDirectory }));
  }

  async open({ key, repoDir, branch, from, title }: PlaceRequest): Promise<Place> {
    const workspace = await this.paseo.workspaces.create({
      idempotencyKey: key,
      title,
      source: from === undefined
        ? { kind: "worktree", cwd: repoDir, action: "checkout", refName: branch }
        : { kind: "worktree", cwd: repoDir, action: "branch-off", refName: from, branchName: branch },
    });
    const dir = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory;
    if (!dir) throw new Error("Paseo 没有给出工作区目录");
    return { id: workspace.id, dir };
  }

  async archive(place: string): Promise<void> {
    const result = await this.paseo.workspaces.ref(place).archive();
    if (!result.archivedAt) throw new Error(`Paseo 没有归档：${result.error ?? result.warnings?.map((w) => JSON.stringify(w)).join("；") ?? "原因不明"}`);
  }

  async sessions(place: string): Promise<ToolSession[]> {
    // 子代理算在上级会话里：它没跑完时上级一直是运行中
    const filter = { workspaceId: place, includeArchived: true, excludeSubagents: true };
    const entries = await pages((page) => this.paseo.agents.list({ filter, includeBackground: true, page }));
    return entries.map(({ agent }): ToolSession => ({
      id: agent.id,
      title: agent.title ?? "会话",
      model: `${agent.provider}/${agent.model ?? "默认"}`,
      running: !agent.archivedAt && (agent.status === "running" || agent.status === "initializing" || (agent.waitingOn ?? 0) > 0 || agent.pendingPermissions.length > 0),
      createdAt: Date.parse(agent.createdAt),
      updatedAt: Date.parse(agent.updatedAt),
      version: `${agent.updatedAt}/${agent.status}`,
      ...(agent.status === "error" && { error: agent.lastError ?? "" }),
    }));
  }

  async entries(session: string): Promise<Entry[]> {
    const { timeline } = this.paseo.agents.ref(session);
    let page = await timeline.refetch({ direction: "tail", limit: 200, projection: "projected" });
    const raw = [...page.entries];
    while (page.hasOlder && page.startCursor) {
      page = await timeline.refetch({ direction: "before", cursor: page.startCursor, limit: 200, projection: "projected" });
      raw.unshift(...page.entries);
    }
    if (page.error) throw new Error(`读不到会话记录：${page.error}`);
    return raw.map(({ item, timestamp }): Entry => {
      const at = Date.parse(timestamp);
      if (item.type === "user_message") return { at, type: "message", ...(item.clientMessageId !== undefined && { id: item.clientMessageId }) };
      if (item.type === "assistant_message") return { at, type: "reply", text: item.text };
      if (item.type === "error") return { at, type: "error", text: item.message };
      return { at, type: "other" };
    });
  }

  async start(place: string, { id, agent, title, text }: { id: string; agent: Agent; title: string; text: string }): Promise<string> {
    const created = await this.paseo.workspaces.ref(place).agents.create({
      idempotencyKey: id,
      clientMessageId: id,
      title,
      config: { provider: agent.model, ...(agent.mode && { modeId: agent.mode }), ...(agent.thinking && { thinkingOptionId: agent.thinking }) },
      prompt: text,
    });
    return created.id;
  }

  async send(session: string, id: string, text: string): Promise<void> {
    await this.paseo.agents.ref(session).send(text, { messageId: id });
  }

  async stop(session: string): Promise<void> {
    // Paseo 没有公开的“停止”，重新打开会话会中断正在跑的这一轮
    await this.paseo.agents.ref(session).reload();
  }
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
