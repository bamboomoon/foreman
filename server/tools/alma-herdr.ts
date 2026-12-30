/**
 * Alma 的 Herdr 编程工具适配器：通过 Alma 本机 HTTP 接口驱动 Herdr 里的外部编程代理（claude、codex、agy）。
 * 工作树复用 Alma 的 /api/workspaces 工作树接口，会话跑在 Herdr pane 中。
 */
import { realpathSync } from "node:fs";
import { z } from "zod";
import type { Provider } from "../../shared/models.ts";
import { split } from "../../shared/models.ts";
import type { Agent, Time } from "../model.ts";
import type { Entry } from "../sessions/transcript.ts";
import { AlmaClient } from "./alma-worktrees.ts";
import type { Place, PlaceRequest, Tool, ToolSession } from "./tool.ts";

const SUPPORTED_AGENTS = ["claude", "codex", "agy"] as const;
type SupportedAgent = (typeof SUPPORTED_AGENTS)[number];
const AGENT_LABELS: Record<SupportedAgent, string> = {
  claude: "Claude Code",
  codex: "Codex",
  agy: "Antigravity",
};
const PERMISSION_MODES = [
  { value: "bypass", label: "自动允许", unattended: true },
  { value: "ask", label: "每次询问", unattended: false },
];

/** 这些状态视为不再运行，其余（working / starting / waiting / blocked 等）都算运行中 */
const SETTLED_STATUS = new Set(["idle", "done", "usage_limited", "disconnected"]);

const agentsSchema = z.object({
  installed: z.array(z.string()).default([]),
});
const herdrModelsSchema = z.object({
  models: z
    .array(
      z.object({
        id: z.string(),
        label: z.string().optional(),
        efforts: z.array(z.string()).optional(),
      }),
    )
    .default([]),
  efforts: z.array(z.string()).optional(),
  launch: z
    .object({
      model: z.array(z.string()).optional(),
      effort: z.array(z.string()).optional(),
    })
    .optional(),
  defaultPermissionMode: z.string().optional(),
});
const herdrChatSchema = z.object({
  pane_id: z.string(),
  tab_id: z.string().optional(),
  tab: z.string().optional(),
  agent: z.string().nullable().optional(),
  status: z.string().default("unknown"),
  title: z.string().optional(),
  cwd: z.string().nullable().optional(),
  sleeping: z.boolean().optional(),
  usage_limit: z.object({ reset_text: z.string().optional() }).nullish(),
  disconnected: z.object({ command: z.string().optional() }).nullish(),
});
const herdrWorkspacesSchema = z.object({
  workspaces: z
    .array(
      z.object({
        workspace_id: z.string(),
        label: z.string().optional(),
        folder: z.string().nullable().optional(),
        chats: z.array(herdrChatSchema).default([]),
      }),
    )
    .default([]),
});
const herdrItemSchema = z.object({
  id: z.string().optional(),
  kind: z.string(),
  time: z.union([z.string(), z.number()]).optional(),
  text: z.string().optional(),
});
const herdrTranscriptSchema = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
  session_id: z.string().optional(),
  settings: z
    .object({
      model: z.string().nullable().optional(),
      permissionMode: z.string().nullable().optional(),
    })
    .nullish(),
  page: z
    .object({
      items: z.array(herdrItemSchema).default([]),
      hasMore: z.boolean().optional(),
      start: z.number().optional(),
      end: z.number().optional(),
    })
    .optional(),
});
const herdrArchiveListSchema = z.object({
  chats: z
    .array(
      z.object({
        id: z.string(),
        archived_at: z.number().optional(),
        last_active_at: z.number().optional(),
        tab: z.string().optional(),
        title: z.string().optional(),
        agent: z.string().optional(),
        session: z.string().optional(),
        cwd: z.string().nullable().optional(),
        folder: z.string().nullable().optional(),
      }),
    )
    .default([]),
});
const herdrTaskResultSchema = z.object({
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
  result: z
    .object({
      pane_id: z.string(),
      tab_id: z.string().optional(),
      workspace_id: z.string().optional(),
      agent: z.string().optional(),
    })
    .optional(),
});

type HerdrChat = z.infer<typeof herdrChatSchema>;
type HerdrItem = z.infer<typeof herdrItemSchema>;

const ID_TAG_HEAD = /^(?:\s*<[a-zA-Z][\w-]*\b[^>]*>\r?\n?)*<!-- foreman:id=([^\s>]+) -->(?:\r?\n|$)/;
const ID_TAG_TAIL = /(?:^|\r?\n)<!-- foreman:id=([^\s>]+) -->(?:\r?\n?\s*<\/[a-zA-Z][\w-]*\b[^>]*>)*\s*$/;
const DEFAULT_TAB = /^Tab \d+$/;
const TRUST_PROMPT = /(trust this (?:folder|repository|project)|do you trust)/i;
const BYPASS_PERMISSIONS = new Set(["bypassPermissions", "bypass", "auto", "danger-full-access"]);

export const tagMessage = (id: string, text: string): string =>
  extractMessageId(text) !== undefined ? text : `${text}\n\n<!-- foreman:id=${id} -->`;

export const extractMessageId = (text: string): string | undefined =>
  ID_TAG_TAIL.exec(text)?.[1] ?? ID_TAG_HEAD.exec(text)?.[1];

const normalizePath = (p: string | null | undefined): string | undefined => {
  if (!p) return undefined;
  let resolved = p;
  try {
    resolved = realpathSync(p);
  } catch {
    // 目录已删除时退回原始路径
  }
  return resolved.replace(/^\/private(?=\/var\/|\/tmp\/)/, "");
};

const parseOptionalTime = (value: string | number | undefined): Time | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const parseTime = (value: string | number | undefined, fallback: Time): Time =>
  parseOptionalTime(value) ?? fallback;

export interface AlmaHerdrOptions {
  /** 如 http://127.0.0.1:23001 */
  url: string;
  /** 工作树放在哪，下面按仓库和分支分目录 */
  worktrees: string;
  /** 发消息、停止后最多等多久 */
  confirmMs?: number;
}

export class AlmaHerdrTool implements Tool {
  private readonly alma: AlmaClient;
  private readonly confirmMs: number;
  /** 记住 paneId 对应的底层 agent session_id、归档 id，以及单调的首次/最近活动时间 */
  private readonly sessionIds = new Map<string, string>();
  private readonly archiveIds = new Map<string, string>();
  private readonly firstSeenAt = new Map<string, Time>();
  private readonly lastActivity = new Map<string, { sig: string; at: Time }>();
  /** 记住每个 agent 的模型启动参数模板（如 codex 使用 ["-m", "{model}"]） */
  private readonly launchModelArgs = new Map<SupportedAgent, string[]>();

  constructor({ url, worktrees, confirmMs = 30_000 }: AlmaHerdrOptions) {
    this.alma = new AlmaClient(url, worktrees);
    this.confirmMs = confirmMs;
  }

  async models(): Promise<Provider[]> {
    const { installed } = agentsSchema.parse(await this.alma.request("GET", "/api/herdr/agents"));
    const available = SUPPORTED_AGENTS.filter((a) => installed.includes(a));
    return Promise.all(
      available.map(async (agent): Promise<Provider> => {
        const data = herdrModelsSchema.parse(await this.alma.request("GET", `/api/herdr/models?agent=${encodeURIComponent(agent)}`));
        if (data.launch?.model?.length) this.launchModelArgs.set(agent, data.launch.model);
        const topEfforts = data.efforts ?? [];
        return {
          value: agent,
          label: AGENT_LABELS[agent],
          state: data.models.length ? "ready" : "unusable",
          models: data.models.map((m) => ({
            value: m.id,
            label: m.label ?? m.id,
            preferred: false,
            thinking: (m.efforts ?? topEfforts).map((level) => ({ value: level, label: level })),
          })),
          modes: PERMISSION_MODES,
        };
      }),
    );
  }

  link(): string {
    return "alma://";
  }

  // ---- 工作区 ----

  places(): Promise<Place[]> {
    return this.alma.places();
  }

  open(request: PlaceRequest): Promise<Place> {
    return this.alma.open(request);
  }

  async archive(place: string): Promise<void> {
    const workspaces = await this.alma.workspaces();
    const target = workspaces.find((w) => w.id === place);
    if (!target) return;
    const dir = normalizePath(target.path);
    // 在删除工作树前先匹配活动 pane，避免目录删除后 realpath 失效导致漏关 pane
    const panes = dir ? await this.activePanes(dir).catch(() => []) : [];
    // 先删工作树；有未提交内容时会拒绝并抛错，不会提前关掉会话
    await this.alma.archive(place);
    if (!panes.length) return;
    // 工作树删掉后，把留在这个目录上的活动 Herdr 会话归档，记录留在工具里
    for (const { chat } of panes) {
      try {
        const archived = z
          .object({
            error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
            chat: z.object({ id: z.string() }).optional(),
          })
          .parse(await this.alma.request("POST", "/api/herdr/archive", { pane: chat.pane_id }));
        if (archived.error || !archived.chat?.id) {
          await this.alma.request("POST", "/api/herdr/close", { pane: chat.pane_id }).catch(() => {});
        } else {
          this.archiveIds.set(chat.pane_id, archived.chat.id);
        }
      } catch {
        // 归档失败（如无 session_id 或目录已删导致替换 shell 启动失败）时关闭 tab，不影响工作树已归档的事实
        await this.alma.request("POST", "/api/herdr/close", { pane: chat.pane_id }).catch(() => {});
      }
    }
  }

  // ---- 会话 ----

  async sessions(place: string): Promise<ToolSession[]> {
    const dir = await this.placeDir(place);
    if (!dir) return [];

    const active = await this.activePanes(dir);
    const activeSessions = await Promise.all(
      active.map(async ({ chat }): Promise<ToolSession> => {
        const meta = await this.peekChat(chat.pane_id);
        if (meta?.session_id) this.sessionIds.set(chat.pane_id, meta.session_id);
        const running = !SETTLED_STATUS.has(chat.status);
        const lastItem = meta?.page?.items.at(-1);
        const now = Date.now();
        const sig = JSON.stringify([chat.status, meta?.page?.end, lastItem?.id, lastItem?.text?.length]);
        const itemTime = parseOptionalTime(lastItem?.time);
        const prevAct = this.lastActivity.get(chat.pane_id);
        const updatedAt = itemTime ?? (prevAct?.sig === sig ? prevAct.at : now);
        this.lastActivity.set(chat.pane_id, { sig, at: updatedAt });
        const firstTime = parseOptionalTime(meta?.page?.items[0]?.time);
        const prevFirst = this.firstSeenAt.get(chat.pane_id);
        const createdAt = Math.min(prevFirst ?? Infinity, firstTime ?? updatedAt);
        this.firstSeenAt.set(chat.pane_id, createdAt);
        const modelName = meta?.settings?.model || "默认";
        const error = chatError(chat);
        const title = chat.tab && !DEFAULT_TAB.test(chat.tab) ? chat.tab : chat.title || chat.tab || "会话";
        return {
          id: chat.pane_id,
          title,
          model: `${chat.agent}/${modelName}`,
          running,
          ...(error !== undefined && { error }),
          createdAt,
          updatedAt,
          version: JSON.stringify([chat.status, title, meta?.page?.end, lastItem?.id, lastItem?.text?.length]),
        };
      }),
    );

    const activeAgentSessions = new Set(
      activeSessions.map((s) => this.sessionIds.get(s.id)).filter((id): id is string => Boolean(id)),
    );
    const archived = await this.archivedChats(dir);
    const archivedSessions: ToolSession[] = [];
    for (const c of archived) {
      if (c.session && activeAgentSessions.has(c.session)) continue;
      // 如果本机记录曾以 pane_id 指向这个归档会话，沿用原 id 以便上层对上
      const mappedPane = [...this.archiveIds.entries()].find(([, aid]) => aid === c.id)?.[0]
        ?? (c.session ? [...this.sessionIds.entries()].find(([, sid]) => sid === c.session)?.[0] : undefined);
      const id = mappedPane ?? `archive:${c.id}`;
      this.archiveIds.set(id, c.id);
      const at = c.last_active_at ?? c.archived_at ?? Date.now();
      const title = c.tab && !DEFAULT_TAB.test(c.tab) ? c.tab : c.title || c.tab || "会话";
      archivedSessions.push({
        id,
        title,
        model: `${c.agent ?? "herdr"}/默认`,
        running: false,
        createdAt: at,
        updatedAt: at,
        version: `archived:${c.id}:${at}`,
      });
    }

    return [...activeSessions, ...archivedSessions];
  }

  async entries(session: string): Promise<Entry[]> {
    const activeItems = await this.readActiveTranscript(session);
    if (activeItems !== undefined) return toHerdrEntries(activeItems);

    // 刚启动或刚打开的活动 pane 可能尚未落盘 transcript，返回空记录而不是报错中断整轮读取
    if (!session.startsWith("archive:") && (await this.findActivePane(session))) return [];

    const archiveId = await this.resolveArchiveId(session);
    if (!archiveId) throw new Error(`Alma Herdr 找不到会话 ${session} 的记录`);
    const archivedItems = await this.readArchivedTranscript(archiveId);
    return toHerdrEntries(archivedItems);
  }

  async start(place: string, { id, agent, title, text }: { id: string; agent: Agent; title: string; text: string }): Promise<string> {
    const dir = await this.placeDir(place);
    if (!dir) throw new Error(`Alma 里找不到工作区 ${place}`);
    const { agentName, modelArgs } = await this.validateAgent(agent);

    // 幂等：如果上次创建后中途断了，按消息编号找回同一个会话
    for (const existing of await this.sessions(place)) {
      const items = await this.entries(existing.id).catch(() => []);
      if (items.some((e) => e.type === "message" && e.id === id)) return existing.id;
    }

    const beforePanes = new Set((await this.activePanes(dir)).map((p) => p.chat.pane_id));
    const tagged = tagMessage(id, text);
    const body = {
      cwd: dir,
      new_workspace: true,
      agent: agentName,
      title,
      args: modelArgs,
      ...(agent.thinking && { reasoningEffort: agent.thinking }),
      text: tagged,
    };

    let res = herdrTaskResultSchema.parse(await this.alma.request("POST", "/api/herdr/task", body));
    if (res.error?.code === "agent_blocked") {
      res = await this.handleTrustPrompt(dir, beforePanes, res.error.message ?? "", tagged);
    }
    if (res.error || !res.result?.pane_id) {
      throw new Error(`Alma Herdr 启动会话失败：${res.error?.message ?? "原因不明"}`);
    }

    const { pane_id: paneId, tab_id: tabId } = res.result;
    if (tabId && title) {
      await this.alma
        .request("POST", "/api/herdr/rpc", { method: "tab.rename", params: { tab_id: tabId, label: title } })
        .catch(() => {});
    }
    if (agent.mode && (agent.mode === "ask" || agent.mode === "bypass")) {
      const current = await this.peekChat(paneId);
      const currentPerm = current?.settings?.permissionMode;
      const isBypass = currentPerm ? BYPASS_PERMISSIONS.has(currentPerm) : true;
      const wantBypass = agent.mode === "bypass";
      if (isBypass !== wantBypass) {
        await this.alma.request("POST", "/api/herdr/permission-mode", { pane_id: paneId, mode: agent.mode, agent: agentName }).catch(() => {});
      }
    }

    await this.confirmDispatched(paneId, id);
    return paneId;
  }

  async send(session: string, id: string, text: string): Promise<void> {
    const existing = await this.entries(session).catch(() => []);
    if (existing.some((e) => e.type === "message" && e.id === id)) return;

    const chat = await this.findActivePane(session);
    if (!chat) throw new Error(`Alma Herdr 找不到活动会话 ${session}`);
    if (!SETTLED_STATUS.has(chat.status)) throw new Error("会话还在跑，不能派新活");

    const res = herdrTaskResultSchema.parse(
      await this.alma.request("POST", "/api/herdr/task", { pane: session, text: tagMessage(id, text) }),
    );
    if (res.error) throw new Error(`Alma Herdr 发送消息失败：${res.error.message ?? res.error.code ?? "原因不明"}`);
    await this.confirmDispatched(session, id);
  }

  async stop(session: string): Promise<void> {
    const deadline = Date.now() + this.confirmMs;
    let lastSend = 0;
    let slept = false;
    while (Date.now() <= deadline) {
      const chat = await this.findActivePane(session);
      if (!chat) return;
      if (SETTLED_STATUS.has(chat.status)) {
        // agy 等代理在收到 escape 回到 idle 后，后台命令子进程可能仍在跑；强制休眠以彻底清理子进程且保留会话可续接
        if (!slept && !chat.sleeping && chat.status !== "disconnected" && chat.status !== "usage_limited") {
          slept = true;
          await this.alma.request("POST", "/api/herdr/sleep", { pane: session, force: true }).catch(() => {});
        }
        return;
      }
      if (Date.now() - lastSend >= 4_000) {
        lastSend = Date.now();
        await this.alma.request("POST", "/api/herdr/rpc", {
          method: "pane.send_keys",
          params: { pane_id: session, keys: ["escape"] },
        });
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    throw new Error(`Alma Herdr 没有停下这个会话：等了 ${Math.round(this.confirmMs / 1000)} 秒`);
  }

  // ---- 内部辅助 ----

  private async validateAgent({ model, thinking }: Agent): Promise<{ agentName: SupportedAgent; modelArgs: string[] }> {
    const { provider, model: modelId } = split(model);
    if (!SUPPORTED_AGENTS.includes(provider as SupportedAgent) || !modelId) {
      throw new Error(`Alma Herdr 不支持模型 ${model}`);
    }
    const agentName = provider as SupportedAgent;
    const providers = await this.models();
    const foundProvider = providers.find((p) => p.value === agentName);
    if (!foundProvider) throw new Error(`Alma Herdr 未安装 ${agentName}`);
    const foundModel = foundProvider.models.find((m) => m.value === modelId);
    if (!foundModel) throw new Error(`Alma Herdr 的 ${agentName} 里没有模型 ${modelId}`);
    if (thinking && foundModel.thinking.length && !foundModel.thinking.some((t) => t.value === thinking)) {
      throw new Error(`Alma Herdr 的 ${model} 没有 ${thinking} 这个思考档位`);
    }
    const template = this.launchModelArgs.get(agentName) ?? ["--model", "{model}"];
    const modelArgs = template.map((arg) => arg.replaceAll("{model}", modelId));
    return { agentName, modelArgs };
  }

  /** 新工作树首次打开代理时会弹出目录/仓库信任确认，仅对明确的信任弹窗自动确认；非信任弹窗关闭刚新建的孤儿 pane */
  private async handleTrustPrompt(
    dir: string,
    beforePanes: Set<string>,
    message: string,
    taggedText: string,
  ): Promise<z.infer<typeof herdrTaskResultSchema>> {
    const createdPane = (await this.activePanes(dir)).find((p) => !beforePanes.has(p.chat.pane_id))?.chat.pane_id;
    const pane = /--pane (\S+)/.exec(message)?.[1] ?? /chat (hc:\S+)/.exec(message)?.[1] ?? createdPane;
    const cleanupOrphan = async () => {
      if (pane && !beforePanes.has(pane)) {
        await this.alma.request("POST", "/api/herdr/close", { pane }).catch(() => {});
      }
    };
    let screen = "";
    if (pane && !TRUST_PROMPT.test(message)) {
      const read = await this.alma
        .request("POST", "/api/herdr/rpc", { method: "pane.read", params: { pane_id: pane } })
        .catch(() => undefined);
      screen = (read as { result?: { read?: { text?: string } } } | undefined)?.result?.read?.text ?? "";
    }
    if (!TRUST_PROMPT.test(message) && !TRUST_PROMPT.test(screen)) {
      await cleanupOrphan();
      throw new Error(`Alma Herdr 会话等待人工处理：${message}`);
    }
    const option = Number(/--option (\d+)/.exec(message)?.[1] ?? trustOptionFromScreen(screen));
    if (!pane || !Number.isFinite(option) || option < 1) {
      await cleanupOrphan();
      throw new Error(`Alma Herdr 目录信任弹窗无法自动确认：${message}`);
    }
    const answer = (await this.alma
      .request("POST", "/api/herdr/answer", { pane, option })
      .catch(() => ({ error: { code: "answer_failed" } }))) as { error?: { code?: string; message?: string } };
    if (answer.error && screen) {
      // Herdr 尚未识别新版无序号的 "Trust this repository?" 界面时，按选项偏移发方向键和回车
      const keys = trustKeysFromScreen(screen, option);
      if (keys.length) {
        await this.alma.request("POST", "/api/herdr/rpc", { method: "pane.send_keys", params: { pane_id: pane, keys } });
      }
    }
    // 等代理离开信任界面进入空闲
    const deadline = Date.now() + Math.min(this.confirmMs, 15_000);
    while (Date.now() < deadline) {
      const chat = await this.findActivePane(pane);
      if (chat && (chat.status === "idle" || chat.status === "done")) break;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    return herdrTaskResultSchema.parse(await this.alma.request("POST", "/api/herdr/task", { pane, text: taggedText }));
  }

  /** 等到消息编号真正出现在会话记录里，避免 transcript 尚未落盘或编号被吞时误判发送成功 */
  private async confirmDispatched(paneId: string, id: string): Promise<void> {
    const deadline = Date.now() + this.confirmMs;
    while (Date.now() <= deadline) {
      const items = await this.readTailTranscript(paneId, 50);
      if (items?.some((it) => it.kind === "user" && extractMessageId(it.text ?? "") === id)) return;
      const chat = await this.findActivePane(paneId);
      if (chat?.status === "disconnected") {
        throw new Error(`Alma Herdr 会话在接收消息前已断开：${chatError(chat) ?? "disconnected"}`);
      }
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
    throw new Error(`Alma Herdr 没有在会话记录里确认到消息编号 ${id}：等了 ${Math.round(this.confirmMs / 1000)} 秒`);
  }

  private async placeDir(place: string): Promise<string | undefined> {
    const ws = (await this.alma.workspaces()).find((w) => w.id === place);
    return normalizePath(ws?.path);
  }

  private async activePanes(dir: string): Promise<{ workspaceId: string; chat: HerdrChat }[]> {
    const { workspaces } = herdrWorkspacesSchema.parse(await this.alma.request("GET", "/api/herdr/workspaces"));
    const out: { workspaceId: string; chat: HerdrChat }[] = [];
    for (const w of workspaces) {
      const wDir = normalizePath(w.folder);
      for (const chat of w.chats) {
        if (!chat.agent) continue;
        const cDir = normalizePath(chat.cwd) ?? wDir;
        if (cDir === dir) out.push({ workspaceId: w.workspace_id, chat });
      }
    }
    return out;
  }

  private async findActivePane(paneId: string): Promise<HerdrChat | undefined> {
    const { workspaces } = herdrWorkspacesSchema.parse(await this.alma.request("GET", "/api/herdr/workspaces"));
    for (const w of workspaces) {
      const found = w.chats.find((c) => c.pane_id === paneId);
      if (found) return found;
    }
    return undefined;
  }

  private async archivedChats(dir: string) {
    try {
      const { chats } = herdrArchiveListSchema.parse(await this.alma.request("GET", "/api/herdr/archive"));
      return chats.filter((c) => {
        const cDir = normalizePath(c.cwd) ?? normalizePath(c.folder);
        return cDir === dir;
      });
    } catch {
      return [];
    }
  }

  private async peekChat(paneId: string) {
    try {
      const data = herdrTranscriptSchema.parse(
        await this.alma.request("GET", `/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=1`),
      );
      return data.error ? undefined : data;
    } catch {
      return undefined;
    }
  }

  private async readTailTranscript(paneId: string, limit: number): Promise<HerdrItem[] | undefined> {
    if (paneId.startsWith("archive:")) return undefined;
    try {
      const parsed = herdrTranscriptSchema.parse(
        await this.alma.request("GET", `/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=${limit}`),
      );
      if (parsed.error || !parsed.page) return undefined;
      if (parsed.session_id) this.sessionIds.set(paneId, parsed.session_id);
      return parsed.page.items;
    } catch {
      return undefined;
    }
  }

  private async readActiveTranscript(paneId: string): Promise<HerdrItem[] | undefined> {
    if (paneId.startsWith("archive:")) return undefined;
    const raw = await this.readPaged((before) =>
      `/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=400${before !== undefined ? `&before=${before}` : ""}`,
    );
    if (!raw) return undefined;
    if (raw.sessionId) this.sessionIds.set(paneId, raw.sessionId);
    const earliest = parseOptionalTime(raw.items[0]?.time);
    if (earliest !== undefined) {
      this.firstSeenAt.set(paneId, Math.min(this.firstSeenAt.get(paneId) ?? Infinity, earliest));
    }
    return raw.items;
  }

  private async readArchivedTranscript(archiveId: string): Promise<HerdrItem[]> {
    const raw = await this.readPaged((before) =>
      `/api/herdr/archive/chat?id=${encodeURIComponent(archiveId)}&limit=400${before !== undefined ? `&before=${before}` : ""}`,
    );
    if (!raw) throw new Error(`读不到归档会话 ${archiveId} 的记录`);
    return raw.items;
  }

  private async readPaged(pathOf: (before?: number) => string): Promise<{ sessionId?: string; items: HerdrItem[] } | undefined> {
    let before: number | undefined;
    const all: HerdrItem[] = [];
    let sessionId: string | undefined;
    for (let pages = 0; pages < 200; pages++) {
      let parsed: z.infer<typeof herdrTranscriptSchema>;
      try {
        parsed = herdrTranscriptSchema.parse(await this.alma.request("GET", pathOf(before)));
      } catch {
        return pages === 0 ? undefined : { ...(sessionId && { sessionId }), items: all };
      }
      if (parsed.error || !parsed.page) return pages === 0 ? undefined : { ...(sessionId && { sessionId }), items: all };
      if (parsed.session_id) sessionId = parsed.session_id;
      all.unshift(...parsed.page.items);
      // 真实 Herdr API 不返回 hasMore，只返回字节偏移 start/end；start > 0 且严格递减即还有更早的页
      if (
        parsed.page.hasMore === false ||
        parsed.page.start === undefined ||
        parsed.page.start <= 0 ||
        parsed.page.items.length === 0 ||
        (before !== undefined && parsed.page.start >= before)
      ) {
        break;
      }
      before = parsed.page.start;
    }
    return { ...(sessionId && { sessionId }), items: all };
  }

  private async resolveArchiveId(session: string): Promise<string | undefined> {
    if (session.startsWith("archive:")) return session.slice("archive:".length);
    const cached = this.archiveIds.get(session);
    if (cached) return cached;
    const sid = this.sessionIds.get(session);
    if (!sid) return undefined;
    const { chats } = herdrArchiveListSchema.parse(await this.alma.request("GET", "/api/herdr/archive"));
    const match = chats.find((c) => c.session === sid);
    if (match) this.archiveIds.set(session, match.id);
    return match?.id;
  }
}

/** 从信任弹窗屏幕中找出 "Yes, I trust ..." 对应的选项序号（1-indexed） */
function trustOptionFromScreen(screen: string): number {
  const lines = screen.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => TRUST_PROMPT.test(l));
  const tail = start >= 0 ? lines.slice(start + 1) : lines;
  const options: string[] = [];
  let inList = false;
  for (const line of tail) {
    const numbered = /^(\d+)\.\s+(.+)$/.exec(line);
    if (numbered) {
      if (/\byes\b.*\btrust\b/i.test(numbered[2]!)) return Number(numbered[1]);
      continue;
    }
    if (/^[❯›>]\s+/.test(line)) {
      inList = true;
      options.push(line.replace(/^[❯›>]\s+/, ""));
      continue;
    }
    if (inList) {
      if (!line || /enter to confirm|esc to cancel/i.test(line)) break;
      options.push(line);
    }
  }
  const idx = options.findIndex((o) => /\byes\b.*\btrust\b/i.test(o));
  return idx >= 0 ? idx + 1 : 0;
}

/** 按屏幕当前光标行和目标选项序号生成按键序列 */
function trustKeysFromScreen(screen: string, option: number): string[] {
  const lines = screen.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => TRUST_PROMPT.test(l));
  const tail = start >= 0 ? lines.slice(start + 1) : lines;
  let cursorIdx = -1;
  let optionCount = 0;
  let inList = false;
  for (const line of tail) {
    if (/^[❯›>]\s+/.test(line)) {
      inList = true;
      cursorIdx = optionCount;
      optionCount++;
      continue;
    }
    if (/^\d+\.\s+/.test(line)) {
      inList = true;
      optionCount++;
      continue;
    }
    if (inList) {
      if (!line || /enter to confirm|esc to cancel/i.test(line)) break;
      optionCount++;
    }
  }
  if (cursorIdx < 0) return [];
  const diff = option - 1 - cursorIdx;
  if (diff === 0) return ["enter"];
  return [...Array<string>(Math.abs(diff)).fill(diff > 0 ? "down" : "up"), "enter"];
}

function chatError(chat: HerdrChat): string | undefined {
  if (chat.status === "usage_limited") {
    return chat.usage_limit?.reset_text ? `Usage limit reached. Resets ${chat.usage_limit.reset_text}` : "Usage limit reached";
  }
  if (chat.status === "disconnected") {
    return chat.disconnected?.command ? `disconnected: ${chat.disconnected.command}` : "disconnected";
  }
  return undefined;
}

/** 把 Herdr 的 transcript 条目转成 Foreman 的统一 Entry */
export function toHerdrEntries(items: HerdrItem[]): Entry[] {
  let cursor = items.map((it) => parseOptionalTime(it.time)).find((t): t is Time => t !== undefined) ?? Date.now();
  const entries: Entry[] = [];
  for (const item of items) {
    const at = parseTime(item.time, cursor);
    cursor = at;
    if (item.kind === "user") {
      const text = item.text ?? "";
      const id = extractMessageId(text) ?? item.id;
      entries.push({ at, type: "message", ...(id !== undefined && { id }) });
      continue;
    }
    if (item.kind === "assistant") {
      const text = item.text?.trim();
      if (text) entries.push({ at, type: "reply", text: item.text! });
      continue;
    }
    if (item.kind === "error") {
      entries.push({ at, type: "error", text: item.text ?? "会话出错" });
      continue;
    }
    if (item.kind === "notice") {
      if (item.text && /interrupt|abort|cancel|error|fail|limit/i.test(item.text)) {
        entries.push({ at, type: "error", text: item.text });
      }
      continue;
    }
    if (item.kind === "thinking") continue;
    entries.push({ at, type: "other" });
  }
  return entries;
}
