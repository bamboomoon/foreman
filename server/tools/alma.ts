/**
 * Alma 的本机接口。它没有公开说明，用的是它自己界面所用的那些，2026-12-25 在 0.4.3047 上实测。
 * 一个工作树是一个工作区（workspace），一个会话是一个线程（thread）。
 */
import { z } from "zod";
import type { Provider } from "../../shared/models.ts";
import type { Agent, Time } from "../model.ts";
import type { Entry } from "../sessions/transcript.ts";
import { AlmaClient, REQUEST_TIMEOUT } from "./alma-worktrees.ts";
import type { Place, PlaceRequest, Tool, ToolSession } from "./tool.ts";
const threadSchema = z.object({
  id: z.string(),
  title: z.string(),
  model: z.string().nullable(),
  workspaceId: z.string().nullable(),
  reasoningEffort: z.string().nullable(),
  metadata: z.looseObject({ foreman: z.string().optional() }).nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const statusSchema = z.object({
  busy: z.boolean(),
  state: z.string(),
  error: z.string().optional(),
  endedAt: z.string().optional(),
  reply: z.object({ messageId: z.string(), text: z.string() }).nullish(),
});
const messageSchema = z.object({
  id: z.string(),
  parentToolCallId: z.string().nullish(),
  message: z.object({ role: z.string(), parts: z.array(z.looseObject({ type: z.string(), text: z.string().optional() })).default([]) }),
  metadata: z
    .looseObject({
      optimisticId: z.string().optional(),
      turnEndReason: z.string().optional(),
      usage: z.looseObject({ streamingDurationMs: z.number().optional() }).optional(),
    })
    .nullish(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const modelsSchema = z.object({
  data: z.array(z.object({ providerId: z.string(), providerName: z.string().nullish(), id: z.string(), name: z.string().nullish(), capabilities: z.looseObject({ reasoningLevels: z.array(z.string()).nullish() }).nullish() })),
});
type Thread = z.infer<typeof threadSchema>;
type Message = z.infer<typeof messageSchema>;

/** 正常说完；被停掉、断掉的没有这个值 */
const NORMAL_END = new Set(["end_turn", "stop"]);
/** Alma 的 ACP 提供方带 -acp 后缀，对外统一成 Foreman 默认设置里的名字 */
const PROVIDER_ALIASES: Record<string, string> = { "antigravity-acp": "antigravity" };
const publicProvider = (id: string) => PROVIDER_ALIASES[id] ?? id;
const formatModel = (raw: string | null) => {
  if (!raw) return "默认";
  const at = raw.indexOf(":");
  return at < 0 ? raw : `${publicProvider(raw.slice(0, at))}/${raw.slice(at + 1)}`;
};

export interface AlmaOptions {
  /** 如 http://127.0.0.1:23001 */
  url: string;
  /** 工作树放在哪，下面按仓库和分支分目录 */
  worktrees: string;
  /** 发消息、停止后最多等多久 */
  confirmMs?: number;
}

export class AlmaTool implements Tool {
  private readonly alma: AlmaClient;
  private readonly confirmMs: number;

  constructor({ url, worktrees, confirmMs = 30_000 }: AlmaOptions) {
    this.alma = new AlmaClient(url, worktrees);
    this.confirmMs = confirmMs;
  }

  async models(): Promise<Provider[]> {
    const { data } = modelsSchema.parse(await this.request("GET", "/api/models"));
    const rawIds = new Set(data.map((m) => m.providerId));
    const providers = new Map<string, Provider>();
    for (const m of data) {
      const alias = PROVIDER_ALIASES[m.providerId];
      const value = alias && !rawIds.has(alias) ? alias : m.providerId;
      const provider = providers.get(value) ?? { value, label: m.providerName ?? value, state: "ready", models: [], modes: [] };
      providers.set(value, provider);
      provider.models.push({ value: m.id, label: m.name ?? m.id, preferred: false, thinking: (m.capabilities?.reasoningLevels ?? []).map((level) => ({ value: level, label: level })) });
    }
    return [...providers.values()];
  }

  link(session: string): string {
    return `alma://thread/${encodeURIComponent(session)}`;
  }

  // ---- 工作区 ----

  places(): Promise<Place[]> {
    return this.alma.places();
  }

  open(request: PlaceRequest): Promise<Place> {
    return this.alma.open(request);
  }

  async archive(place: string): Promise<void> {
    // Alma 删除子工作树时把会话的 workspaceId 清空。仅接回本次归档前仍属于这里的程序会话。
    const owned = (await this.threads(place)).filter((t) => /^foreman:[^:]+:(job|triage):/.test(t.metadata?.foreman ?? ""));
    const workspace = await this.alma.archive(place);
    if (!workspace?.parentWorkspaceId) return;
    const results = await Promise.allSettled(owned.map(async (thread) => {
      const path = `/api/threads/${thread.id}`;
      const current = threadSchema.parse(await this.request("GET", path));
      if (current.workspaceId !== null || current.metadata?.foreman !== thread.metadata?.foreman) return;
      const updated = threadSchema.parse(await this.request("PUT", path, { workspaceId: workspace.parentWorkspaceId }));
      if (updated.workspaceId !== workspace.parentWorkspaceId) throw new Error(`会话“${thread.title}”未能归回原项目`);
    }));
    const failed = results.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
  }

  // ---- 会话 ----

  async sessions(place: string): Promise<ToolSession[]> {
    return Promise.all((await this.threads(place)).map(async (t): Promise<ToolSession> => {
      const status = await this.status(t.id);
      return {
        id: t.id,
        title: t.title,
        model: formatModel(t.model),
        // 后台命令没跑完时，Alma 自己就算运行中
        running: status.busy,
        createdAt: Date.parse(t.createdAt),
        updatedAt: Date.parse(t.updatedAt),
        version: JSON.stringify([t.updatedAt, status.state, status.endedAt, status.reply?.messageId, status.reply?.text.length]),
        ...(status.state === "error" && { error: status.error ?? "" }),
      };
    }));
  }

  async entries(session: string): Promise<Entry[]> {
    return toEntries(await this.messages(session));
  }

  async start(place: string, { id, agent, title, text }: { id: string; agent: Agent; title: string; text: string }): Promise<string> {
    const model = await this.model(agent);
    // 上次建好线程就断了：接着用，发消息那步自己会去重
    const thread = (await this.threads(place)).find((t) => t.metadata?.foreman === id) ?? (await this.create(place, id, title, model, agent));
    await this.dispatch(thread, id, text);
    return thread.id;
  }

  private async create(place: string, id: string, title: string, model: string, agent: Agent): Promise<Thread> {
    const { id: thread } = threadSchema.parse(await this.request("POST", "/api/threads", { title, model, workspaceId: place, ...(agent.thinking && { reasoningEffort: agent.thinking }) }));
    // 标记建的时候不收，更新时才收
    return threadSchema.parse(await this.request("PUT", `/api/threads/${thread}`, { metadata: { titleByUser: true, foreman: id } }));
  }

  async send(session: string, id: string, text: string): Promise<void> {
    const thread = threadSchema.parse(await this.request("GET", `/api/threads/${session}`));
    // 正在跑时发消息会插进当前这一轮
    if ((await this.status(session)).busy) throw new Error("会话还在跑，不能派新活");
    await this.dispatch(thread, id, text);
  }

  async stop(session: string): Promise<void> {
    await this.command({ type: "stop_generation", data: { threadId: session } }, async () => !(await this.status(session)).busy, "Alma 没有停下这个会话");
  }

  /** 发出去并等到它出现在会话记录里。同一个编号 Alma 只收一次，但只记 30 分钟，所以先查 */
  private async dispatch(thread: Thread, id: string, text: string): Promise<void> {
    const arrived = async () => (await this.messages(thread.id)).some((m) => m.metadata?.optimisticId === id);
    if (await arrived()) return;
    await this.command(
      {
        type: "generate_response",
        data: {
          threadId: thread.id,
          model: thread.model,
          ...(thread.reasoningEffort && { reasoningEffort: thread.reasoningEffort }),
          optimisticId: id,
          userMessage: { role: "user", parts: [{ type: "text", text }] },
          userMessageMetadata: { optimisticId: id },
        },
      },
      arrived,
      "Alma 没有收下消息",
    );
  }

  /** 模型或档位不对时 Alma 不报错，会悄悄换一个，所以先核对 */
  private async model({ model, thinking }: Agent): Promise<string> {
    const { data } = modelsSchema.parse(await this.request("GET", "/api/models"));
    const found = data.find((m) => `${m.providerId}/${m.id}` === model) ?? data.find((m) => `${publicProvider(m.providerId)}/${m.id}` === model);
    if (!found) throw new Error(`Alma 里没有模型 ${model}`);
    const levels = found.capabilities?.reasoningLevels;
    if (thinking && levels && !levels.includes(thinking)) throw new Error(`Alma 里的 ${model} 没有 ${thinking} 这个思考档位`);
    return `${found.providerId}:${found.id}`;
  }

  private async threads(place: string): Promise<Thread[]> {
    const all = z.array(z.looseObject({ workspaceId: z.string().nullable() })).parse(await this.request("GET", "/api/threads"));
    return all.filter((t) => t.workspaceId === place).map((t) => threadSchema.parse(t));
  }

  private async status(thread: string): Promise<z.infer<typeof statusSchema>> {
    return statusSchema.parse(await this.request("GET", `/api/threads/${thread}/run-status?reply=1`));
  }

  private async messages(thread: string): Promise<Message[]> {
    return z.array(messageSchema).parse(await this.request("GET", `/api/threads/${thread}/messages`));
  }

  // ---- 通信 ----

  private request(method: string, path: string, body?: object): Promise<unknown> {
    return this.alma.request(method, path, body);
  }

  /** 这两种操作只有 WebSocket 接口，没有答复，所以反复查到生效为止 */
  private async command(message: object, done: () => Promise<boolean>, failure: string): Promise<void> {
    const socket = new WebSocket(`${this.alma.url.replace(/^http/, "ws")}/ws/threads`);
    let refused: string | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("连不上 Alma")), REQUEST_TIMEOUT);
        socket.onopen = () => (clearTimeout(timer), resolve());
        socket.onerror = () => (clearTimeout(timer), reject(new Error("连不上 Alma")));
      });
      socket.onmessage = ({ data }) => {
        // 只有这条连接自己发的请求出错才会收到 error
        const reply = JSON.parse(String(data)) as { type?: string; data?: { error?: string } };
        if (reply.type === "error") refused = reply.data?.error ?? "原因不明";
      };
      socket.send(JSON.stringify(message));
      const deadline = Date.now() + this.confirmMs;
      while (!(await done())) {
        if (refused !== undefined) throw new Error(`${failure}：${refused}`);
        if (Date.now() > deadline) throw new Error(`${failure}：等了 ${Math.round(this.confirmMs / 1000)} 秒`);
        await new Promise((resolve) => setTimeout(resolve, 300));
      }
    } finally {
      socket.close();
    }
  }
}

/** Alma 把一轮回复存成一条消息，这里拆开 */
export function toEntries(messages: Message[]): Entry[] {
  return messages.filter((m) => !m.parentToolCallId).flatMap(({ id, message, metadata, createdAt, updatedAt }): Entry[] => {
    const at = Date.parse(createdAt);
    if (message.role === "user") return [{ at, type: "message", id: metadata?.optimisticId ?? id }];
    if (message.role !== "assistant") return [];
    const spent = metadata?.usage?.streamingDurationMs;
    // updatedAt 之后还会因为别的原因变，有用时就用用时
    const end: Time = spent === undefined ? Date.parse(updatedAt) : at + spent;
    const parts = message.parts.filter((p) => p.type !== "step-start" && p.type !== "reasoning" && !(p.type === "text" && !p.text?.trim()));
    const entries = parts.map((p, i): Entry => {
      const time = i === parts.length - 1 ? end : at;
      return p.type === "text" ? { at: time, type: "reply", text: p.text! } : { at: time, type: "other" };
    });
    const ended = metadata?.turnEndReason !== undefined && NORMAL_END.has(metadata.turnEndReason);
    if (ended) return entries;
    // 额度用完的提示可能就写在最后那段话里，带上它
    return [...entries, { at: end, type: "error", text: parts.findLast((p) => p.type === "text")?.text ?? "这一轮没有正常结束" }];
  });
}
