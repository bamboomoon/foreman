/**
 * Alma 的 Herdr 编程工具适配器：通过 Alma 本机 HTTP 接口驱动 Herdr 里的外部编程代理（claude、codex、agy）。
 * 工作树复用 Alma 的 /api/workspaces 工作树接口，会话跑在 Herdr pane 中。
 */
import { existsSync } from "node:fs";
import { z } from "zod";
import type { Provider } from "../../shared/models.ts";
import { split } from "../../shared/models.ts";
import type { Agent, Time } from "../model.ts";
import { run } from "../run.ts";
import { quotaResetAt } from "../sessions/quota.ts";
import type { Entry } from "../sessions/transcript.ts";
import { AlmaClient, normalizePath } from "./alma-worktrees.ts";
import type { Place, PlaceRequest, Tool, ToolSession } from "./tool.ts";

export { normalizePath };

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
const NO_TRANSCRIPT_CODES = new Set(["not_found", "pane_not_found", "no_session", "no_transcript"]);
const BYPASS_PERMISSIONS = new Set(["bypassPermissions", "bypass", "auto", "danger-full-access"]);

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
        session: z.string().optional(),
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
const herdrSleepResultSchema = z.object({
  ok: z.boolean().optional(),
  error: z.object({ code: z.string().optional(), message: z.string().optional() }).optional(),
});

type HerdrChat = z.infer<typeof herdrChatSchema>;
type HerdrItem = z.infer<typeof herdrItemSchema>;

const DEFAULT_TAB = /^Tab \d+$/;
const TRUST_PROMPT = /(trust this (?:folder|repository|project)|do you trust)/i;
const OPEN_TAG = /^<[a-zA-Z][\w-]*\b[^>]*>/;
const CLOSE_TAG = /<\/([a-zA-Z][\w-]*)\b[^>]*>$/;
const HEAD_TAG_PAIR = /^<([a-zA-Z][\w-]*)\b[^>]*>[^<]*<\/\1>/;
const REMINDER_TAGS = new Set(["system-reminder", "environment_context"]);
const ID_COMMENT_TAIL = /(?:^|\r?\n)[ \t]*<!-- foreman:id=([^\s>]+) -->$/;
const ID_COMMENT_HEAD = /^<!-- foreman:id=([^\s>]+) -->(?:\r?\n|$)/;
const FAILURE_NOTICE = /^(?:interrupted|aborted|cancelled|canceled|stopped|killed|disconnected|crashed|timed out)\b|\b(?:session (?:interrupted|aborted|ended unexpectedly|disconnected|timed out)|process (?:killed|crashed)|request failed)\b/i;
const MAP_LIMIT = 500;

export const tagMessage = (id: string, text: string): string =>
  extractMessageId(text) === id ? text : `${text}\n\n<!-- foreman:id=${id} -->`;

/** 线性时间从尾部向前查找最后一个匹配 `<tagName...>` 开标签的位置 */
function findLastOpeningTag(text: string, tagName: string, beforeIndex: number): number {
  const lower = text.slice(0, beforeIndex).toLowerCase();
  const needle = `<${tagName.toLowerCase()}`;
  let pos = lower.lastIndexOf(needle);
  while (pos >= 0) {
    const nextChar = lower[pos + needle.length];
    if (nextChar === ">" || nextChar === " " || nextChar === "\t" || nextChar === "\n" || nextChar === "\r") {
      const gt = lower.indexOf(">", pos + needle.length);
      if (gt >= 0 && gt < beforeIndex) return pos;
    }
    pos = pos > 0 ? lower.lastIndexOf(needle, pos - 1) : -1;
  }
  return -1;
}

/** 线性时间提取首尾的程序消息编号（零嵌套回溯），兼容各类包装标签、尾随系统提示与旧前缀 */
export function extractMessageId(text: string): string | undefined {
  let tail = text.trimEnd();
  for (let i = 0; i < 16; i++) {
    const matched = ID_COMMENT_TAIL.exec(tail);
    if (matched) return matched[1];
    const close = CLOSE_TAG.exec(tail);
    if (close) {
      const tagName = close[1]!;
      if (REMINDER_TAGS.has(tagName.toLowerCase())) {
        const openAt = findLastOpeningTag(tail, tagName, close.index);
        if (openAt >= 0) {
          tail = tail.slice(0, openAt).trimEnd();
          continue;
        }
      }
      tail = tail.slice(0, close.index).trimEnd();
      continue;
    }
    break;
  }
  let head = text.trimStart();
  for (let i = 0; i < 16; i++) {
    const matched = ID_COMMENT_HEAD.exec(head);
    if (matched) return matched[1];
    const pair = HEAD_TAG_PAIR.exec(head);
    if (pair) {
      head = head.slice(pair[0].length).trimStart();
      continue;
    }
    const open = OPEN_TAG.exec(head);
    if (open) {
      head = head.slice(open[0].length).trimStart();
      continue;
    }
    break;
  }
  return undefined;
}

function rememberBounded<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size > MAP_LIMIT) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
}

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
  /** 记住每个 agent 的模型启动参数模板与默认权限模式 */
  private readonly launchModelArgs = new Map<SupportedAgent, string[]>();
  private readonly defaultPermissionModes = new Map<SupportedAgent, string>();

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
        else this.launchModelArgs.delete(agent);
        if (data.defaultPermissionMode) this.defaultPermissionModes.set(agent, data.defaultPermissionMode);
        else this.defaultPermissionModes.delete(agent);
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
    // 先确认工作树没有未提交/未跟踪改动，有改动直接拒绝且不碰任何会话
    if (existsSync(target.path)) {
      const { stdout } = await run("git", ["status", "--porcelain"], { cwd: target.path, timeoutMs: 30_000 });
      if (stdout.trim()) throw new Error("工作树有未提交的内容，不能归档");
    }
    const dir = normalizePath(target.path);
    const panes = dir ? await this.activePanes(dir) : [];
    // 在目录尚未删除前归档 pane：既保留 Herdr 归档记录（避免目录已删触发 spawn_failed），也释放 Windows 目录占用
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
          rememberBounded(this.archiveIds, chat.pane_id, archived.chat.id);
        }
      } catch {
        await this.alma.request("POST", "/api/herdr/close", { pane: chat.pane_id }).catch(() => {});
      }
      this.firstSeenAt.delete(chat.pane_id);
      this.lastActivity.delete(chat.pane_id);
    }
    // 归档掉临时工作区最后一个代理 pane 时，Herdr 会自动补一个空白 shell tab（agent: null）保活工作区；
    // 不依赖 panes.length，确保半失败重试时也能清理残留的空白 shell 并释放 Windows 目录占用
    if (dir) {
      try {
        for (let attempt = 0; attempt < 4; attempt++) {
          const { workspaces: herdrWs } = herdrWorkspacesSchema.parse(await this.alma.request("GET", "/api/herdr/workspaces"));
          const own = herdrWs.filter((w) => normalizePath(w.folder) === dir);
          if (!own.length) break;
          const shells = own.flatMap((w) => w.chats).filter((c) => !c.agent);
          for (const chat of shells) {
            await this.alma.request("POST", "/api/herdr/close", { pane: chat.pane_id }).catch(() => {});
          }
          if (!shells.length && attempt > 0) break;
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      } catch {
        // 忽略清理空白 shell 时的偶发失败，不阻塞工作树删除
      }
    }
    await this.alma.archive(place);
  }

  // ---- 会话 ----

  async sessions(place: string): Promise<ToolSession[]> {
    const dir = await this.placeDir(place);
    if (!dir) return [];

    // Herdr 的空闲会话会自动休眠（仍在 activePanes 中且可续接）；已归档会话无法再 send，不暴露为可续接会话，仅通过 entries() 保留回读
    const { matched: active, allPaneIds } = await this.listActivePanes(dir);
    for (const pid of this.firstSeenAt.keys()) if (!allPaneIds.has(pid)) this.firstSeenAt.delete(pid);
    for (const pid of this.lastActivity.keys()) if (!allPaneIds.has(pid)) this.lastActivity.delete(pid);

    return Promise.all(
      active.map(async ({ chat }): Promise<ToolSession> => {
        const meta = await this.peekChat(chat.pane_id);
        if (meta?.session_id) rememberBounded(this.sessionIds, chat.pane_id, meta.session_id);
        const running = !SETTLED_STATUS.has(chat.status);
        const lastItem = meta?.page?.items.at(-1);
        const now = Date.now();
        const prevAct = this.lastActivity.get(chat.pane_id);
        let updatedAt: Time;
        if (meta === undefined && prevAct !== undefined) {
          // peekChat 瞬时失败时不重置卡死计时器
          updatedAt = prevAct.at;
        } else {
          const sig = JSON.stringify([chat.status, meta?.page?.end, lastItem?.id, lastItem?.text?.length]);
          const itemTime = parseOptionalTime(lastItem?.time);
          updatedAt = itemTime ?? (prevAct?.sig === sig ? prevAct.at : now);
          this.lastActivity.set(chat.pane_id, { sig, at: updatedAt });
        }
        // 重启后首次见到多页会话时，补读一次完整记录锁定真实首条时间，避免把最后一条时间当成 createdAt
        if (!this.firstSeenAt.has(chat.pane_id) && meta?.page?.start !== undefined && meta.page.start > 0) {
          await this.readActiveTranscript(chat.pane_id).catch(() => undefined);
        }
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
  }

  async entries(session: string): Promise<Entry[]> {
    const activeItems = await this.readActiveTranscript(session);
    if (activeItems !== undefined) return toHerdrEntries(activeItems, this.firstSeenAt.get(session));

    // 刚启动或刚打开的活动 pane 尚未落盘 transcript（not_found / no_session），返回空记录而不是报错中断整轮读取
    if (!session.startsWith("archive:") && (await this.findActivePane(session))) return [];

    const archiveId = await this.resolveArchiveId(session);
    if (!archiveId) throw new Error(`Alma Herdr 找不到会话 ${session} 的记录`);
    const archivedItems = await this.readArchivedTranscript(archiveId);
    return toHerdrEntries(archivedItems, this.firstSeenAt.get(session));
  }

  async start(place: string, { id, agent, title, text }: { id: string; agent: Agent; title: string; text: string }): Promise<string> {
    const dir = await this.placeDir(place);
    if (!dir) throw new Error(`Alma 里找不到工作区 ${place}`);
    const { agentName, modelArgs } = await this.validateAgent(agent);

    // 幂等：如果上次创建后中途断了，按消息编号找回同一个会话；读不到记录时不吞错，防止重复启动
    for (const existing of await this.sessions(place)) {
      const items = await this.entries(existing.id);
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
      const effectivePerm = current?.settings?.permissionMode ?? this.defaultPermissionModes.get(agentName);
      const wantBypass = agent.mode === "bypass";
      const isBypass = effectivePerm ? BYPASS_PERMISSIONS.has(effectivePerm) : undefined;
      if (isBypass === undefined || isBypass !== wantBypass) {
        await this.alma.request("POST", "/api/herdr/permission-mode", { pane_id: paneId, mode: agent.mode, agent: agentName }).catch(() => {});
      }
    }

    await this.confirmDispatched(paneId, id);
    return paneId;
  }

  async send(session: string, id: string, text: string): Promise<void> {
    // 发送前必须读回会话记录确认未重复派发；读不到记录（含 undefined）时不冒然重发
    const activeItems = await this.readActiveTranscript(session);
    if (activeItems === undefined) throw new Error(`Alma Herdr 读不到会话 ${session} 的记录，暂不重发`);
    if (toHerdrEntries(activeItems, this.firstSeenAt.get(session)).some((e) => e.type === "message" && e.id === id)) return;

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
    const stepMs = Math.min(3_500, Math.max(200, Math.floor(this.confirmMs / 3)));
    let lastEscape = 0;
    let lastSleep = 0;
    let escapeAttempts = 0;
    let sleepUnsupported = false;
    while (Date.now() <= deadline) {
      const chat = await this.findActivePane(session);
      if (!chat) return;
      const settled = SETTLED_STATUS.has(chat.status);
      if (settled && (chat.sleeping || chat.status === "disconnected" || chat.status === "usage_limited" || sleepUnsupported)) {
        return;
      }
      const now = Date.now();
      // 已回到空闲，或发过 escape 超过一个周期仍未停下：升级强制休眠清理前台与后台子进程，同时保留会话可续接
      const shouldSleep = !sleepUnsupported && (settled || (escapeAttempts > 0 && now - lastEscape >= stepMs));
      if (shouldSleep && now - lastSleep >= stepMs) {
        lastSleep = now;
        const sleepRes = await this.requestSleep(session);
        if (sleepRes === "ok") {
          const after = await this.findActivePane(session);
          if (!after || SETTLED_STATUS.has(after.status)) return;
        } else if (sleepRes === "unsupported") {
          sleepUnsupported = true;
          if (settled) return;
        }
      }
      // 尚未停下且 sleep 未能立即生效（含不支持/busy/failed）时，继续按间隔补发 escape
      if (!settled && now - lastEscape >= stepMs) {
        lastEscape = now;
        escapeAttempts++;
        await this.alma
          .request("POST", "/api/herdr/rpc", {
            method: "pane.send_keys",
            params: { pane_id: session, keys: ["escape"] },
          })
          .catch(() => {});
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(400, stepMs)));
    }
    throw new Error(`Alma Herdr 没有停下这个会话：等了 ${Math.round(this.confirmMs / 1000)} 秒`);
  }

  // ---- 内部辅助 ----

  private async requestSleep(paneId: string): Promise<"ok" | "busy" | "unsupported" | "failed"> {
    try {
      const raw = await this.alma.request("POST", "/api/herdr/sleep", { pane: paneId, force: true });
      const parsed = herdrSleepResultSchema.parse(raw);
      if (!parsed.error && parsed.ok !== false) return "ok";
      if (parsed.error?.code === "busy") return "busy";
      if (parsed.error?.code === "no_session" || parsed.error?.code === "not_found") return "unsupported";
      return "failed";
    } catch (error) {
      if (error instanceof Error && /（404）/.test(error.message)) return "unsupported";
      return "failed";
    }
  }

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
    if (thinking && !foundModel.thinking.some((t) => t.value === thinking)) {
      throw new Error(`Alma Herdr 的 ${model} 没有 ${thinking} 这个思考档位`);
    }
    const template = this.launchModelArgs.get(agentName) ?? ["--model", "{model}"];
    const modelArgs = template.map((arg) => arg.replaceAll("{model}", modelId));
    return { agentName, modelArgs };
  }

  /** 新工作树首次打开代理时会弹出目录/仓库信任确认，仅对明确的信任弹窗自动确认；非信任弹窗或后续失败关闭刚新建的孤儿 pane */
  private async handleTrustPrompt(
    dir: string,
    beforePanes: Set<string>,
    message: string,
    taggedText: string,
  ): Promise<z.infer<typeof herdrTaskResultSchema>> {
    const explicitPane = /--pane ([^\s`'",;)]+)/.exec(message)?.[1] ?? /chat (hc:[^\s`'",;)]+)/.exec(message)?.[1];
    const newPanes = (await this.activePanes(dir)).filter((p) => !beforePanes.has(p.chat.pane_id)).map((p) => p.chat.pane_id);
    const pane = explicitPane ?? (newPanes.length === 1 ? newPanes[0] : undefined);
    const cleanupOrphan = async () => {
      // 仅关闭明确属于本次启动且新建的孤儿 pane，避免并发启动时误关兄弟审核会话
      if (pane && !beforePanes.has(pane)) {
        await this.alma.request("POST", "/api/herdr/close", { pane }).catch(() => {});
      }
    };
    let screen: string | undefined;
    const readScreen = async () => {
      if (screen !== undefined || !pane) return screen ?? "";
      const read = await this.alma
        .request("POST", "/api/herdr/rpc", { method: "pane.read", params: { pane_id: pane } })
        .catch(() => undefined);
      screen = (read as { result?: { read?: { text?: string } } } | undefined)?.result?.read?.text ?? "";
      return screen;
    };
    if (!TRUST_PROMPT.test(message) && !TRUST_PROMPT.test(await readScreen())) {
      await cleanupOrphan();
      throw new Error(`Alma Herdr 会话等待人工处理：${message}`);
    }
    const optionFromMsg = /--option (\d+)/.exec(message)?.[1];
    const option = Number(optionFromMsg ?? trustOptionFromScreen(await readScreen()));
    if (!pane || !Number.isFinite(option) || option < 1) {
      await cleanupOrphan();
      throw new Error(`Alma Herdr 目录信任弹窗无法自动确认：${message}`);
    }
    try {
      const answer = (await this.alma
        .request("POST", "/api/herdr/answer", { pane, option })
        .catch(() => ({ error: { code: "answer_failed" } }))) as { error?: { code?: string; message?: string } };
      if (answer.error) {
        // Herdr 尚未识别新版无序号的 "Trust this repository?" 界面时，读屏按选项偏移发方向键和回车
        const keys = trustKeysFromScreen(await readScreen(), option);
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
      const next = herdrTaskResultSchema.parse(await this.alma.request("POST", "/api/herdr/task", { pane, text: taggedText }));
      if (next.error || !next.result?.pane_id) {
        await cleanupOrphan();
      }
      return next;
    } catch (error) {
      await cleanupOrphan();
      throw error;
    }
  }

  /** 等到消息编号真正出现在会话记录里，避免 transcript 尚未落盘或编号被吞时误判发送成功 */
  private async confirmDispatched(paneId: string, id: string): Promise<void> {
    const deadline = Date.now() + this.confirmMs;
    let lastFullEnd: number | undefined;
    while (Date.now() <= deadline) {
      const tail = await this.readTailTranscript(paneId, 50);
      if (tail?.items.some((it) => it.kind === "user" && extractMessageId(it.text ?? "") === id)) return;
      // 代理输出极快超过尾部 50 条窗口时，仅在分页尾偏移推进时回退读全量核对，避免高频重复拉全量分页
      if (tail && tail.start > 0 && tail.end !== lastFullEnd) {
        lastFullEnd = tail.end;
        const full = await this.readActiveTranscript(paneId).catch(() => undefined);
        if (full?.some((it) => it.kind === "user" && extractMessageId(it.text ?? "") === id)) return;
      }
      const chat = await this.findActivePane(paneId);
      if (!chat) {
        throw new Error(`Alma Herdr 会话 ${paneId} 在确认消息前已关闭`);
      }
      if (chat.status === "disconnected") {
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

  private async listActivePanes(dir: string): Promise<{ matched: { workspaceId: string; chat: HerdrChat }[]; allPaneIds: Set<string> }> {
    const { workspaces } = herdrWorkspacesSchema.parse(await this.alma.request("GET", "/api/herdr/workspaces"));
    const matched: { workspaceId: string; chat: HerdrChat }[] = [];
    const allPaneIds = new Set<string>();
    for (const w of workspaces) {
      const wDir = normalizePath(w.folder);
      for (const chat of w.chats) {
        allPaneIds.add(chat.pane_id);
        if (!chat.agent) continue;
        const cDir = normalizePath(chat.cwd) ?? wDir;
        if (cDir === dir) matched.push({ workspaceId: w.workspace_id, chat });
      }
    }
    return { matched, allPaneIds };
  }

  private async activePanes(dir: string): Promise<{ workspaceId: string; chat: HerdrChat }[]> {
    return (await this.listActivePanes(dir)).matched;
  }

  private async findActivePane(paneId: string): Promise<HerdrChat | undefined> {
    const { workspaces } = herdrWorkspacesSchema.parse(await this.alma.request("GET", "/api/herdr/workspaces"));
    for (const w of workspaces) {
      const found = w.chats.find((c) => c.pane_id === paneId);
      if (found) return found;
    }
    return undefined;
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

  private async readTailTranscript(paneId: string, limit: number): Promise<{ items: HerdrItem[]; start: number; end: number } | undefined> {
    if (paneId.startsWith("archive:")) return undefined;
    try {
      const parsed = herdrTranscriptSchema.parse(
        await this.alma.request("GET", `/api/herdr/chat?pane=${encodeURIComponent(paneId)}&limit=${limit}`),
      );
      if (parsed.error || !parsed.page) return undefined;
      if (parsed.session_id) rememberBounded(this.sessionIds, paneId, parsed.session_id);
      return { items: parsed.page.items, start: parsed.page.start ?? 0, end: parsed.page.end ?? parsed.page.items.length };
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
    if (raw.sessionId) rememberBounded(this.sessionIds, paneId, raw.sessionId);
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

  /**
   * 按字节偏移 start/end 向前翻完所有分页；首页明确返回 not_found/pane_not_found/no_session 时返回 undefined，
   * 其余错误（网络超时、HTTP 5xx、翻页中途出错或页数超限）均严格抛错，绝不返回截断记录。
   */
  private async readPaged(pathOf: (before?: number) => string): Promise<{ sessionId?: string; items: HerdrItem[] } | undefined> {
    let before: number | undefined;
    const chunks: HerdrItem[][] = [];
    let sessionId: string | undefined;
    const maxPages = 200;
    for (let pages = 0; pages < maxPages; pages++) {
      const parsed = herdrTranscriptSchema.parse(await this.alma.request("GET", pathOf(before)));
      if (parsed.error) {
        const missing =
          (parsed.error.code !== undefined && NO_TRANSCRIPT_CODES.has(parsed.error.code)) ||
          (parsed.error.message !== undefined && /no chat transcript|pane not found/i.test(parsed.error.message));
        if (pages === 0 && missing) return undefined;
        throw new Error(`Alma Herdr 读取会话记录失败：${parsed.error.message ?? parsed.error.code ?? "原因不明"}`);
      }
      if (!parsed.page) {
        if (pages === 0) return undefined;
        throw new Error("Alma Herdr 翻页读取会话记录时缺少 page 字段");
      }
      if (parsed.session_id) sessionId = parsed.session_id;
      chunks.push(parsed.page.items);
      // 真实 Herdr API 不返回 hasMore，只返回字节偏移 start/end；start > 0 且严格递减即还有更早的页（不因空元数据页提前截断）
      if (
        parsed.page.hasMore === false ||
        parsed.page.start === undefined ||
        parsed.page.start <= 0 ||
        (before !== undefined && parsed.page.start >= before)
      ) {
        return { ...(sessionId && { sessionId }), items: flattenUnique(chunks) };
      }
      before = parsed.page.start;
    }
    throw new Error(`Alma Herdr 会话记录超过 ${maxPages} 页上限，未能读取完整`);
  }

  private async resolveArchiveId(session: string): Promise<string | undefined> {
    if (session.startsWith("archive:")) return session.slice("archive:".length);
    const cached = this.archiveIds.get(session);
    if (cached) return cached;
    const sid = this.sessionIds.get(session);
    if (!sid) return undefined;
    const { chats } = herdrArchiveListSchema.parse(await this.alma.request("GET", "/api/herdr/archive"));
    const match = chats.find((c) => c.session === sid);
    if (match) rememberBounded(this.archiveIds, session, match.id);
    return match?.id;
  }
}

function flattenUnique(chunks: HerdrItem[][]): HerdrItem[] {
  const seen = new Set<string>();
  const out: HerdrItem[] = [];
  for (let i = chunks.length - 1; i >= 0; i--) {
    for (const item of chunks[i]!) {
      if (item.id) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
      }
      out.push(item);
    }
  }
  return out;
}

/** 解析信任弹窗里的选项列表和当前光标所在下标（0-indexed） */
function parseTrustMenu(screen: string): { options: { num?: number; text: string }[]; cursorIdx: number } {
  const lines = screen.split("\n").map((l) => l.trim());
  const start = lines.findIndex((l) => TRUST_PROMPT.test(l));
  const tail = start >= 0 ? lines.slice(start + 1) : lines;
  const blocks: string[][] = [];
  let current: string[] = [];
  for (const line of tail) {
    if (!line || /enter to confirm|esc to cancel|press enter/i.test(line)) {
      if (current.length) {
        blocks.push(current);
        current = [];
      }
      continue;
    }
    current.push(line);
  }
  if (current.length) blocks.push(current);

  const menu = blocks.find((block) => block.some((l) => /^[❯›>]\s*/.test(l) || /^\d+\.\s+/.test(l)));
  if (!menu) return { options: [], cursorIdx: -1 };

  const options: { num?: number; text: string }[] = [];
  let cursorIdx = -1;
  for (const line of menu) {
    const cursor = /^[❯›>]\s*(.+)$/.exec(line);
    const body = cursor ? cursor[1]! : line;
    const numbered = /^(\d+)\.\s+(.+)$/.exec(body);
    if (cursor) cursorIdx = options.length;
    options.push(numbered ? { num: Number(numbered[1]), text: numbered[2]! } : { text: body });
  }
  return { options, cursorIdx };
}

/** 从信任弹窗屏幕中找出 "Yes, I trust ..." 对应的选项序号（1-indexed） */
export function trustOptionFromScreen(screen: string): number {
  const { options } = parseTrustMenu(screen);
  for (let i = 0; i < options.length; i++) {
    const opt = options[i]!;
    if (/\byes\b.*\btrust\b/i.test(opt.text)) return opt.num ?? i + 1;
  }
  return 0;
}

/** 按屏幕当前光标行和目标选项序号生成按键序列 */
export function trustKeysFromScreen(screen: string, option: number): string[] {
  const { options, cursorIdx } = parseTrustMenu(screen);
  if (cursorIdx < 0 || !options.length) return [];
  const targetIdx = options.findIndex((o, i) => (o.num ?? i + 1) === option);
  if (targetIdx < 0) return [];
  const diff = targetIdx - cursorIdx;
  if (diff === 0) return ["enter"];
  return [...Array<string>(Math.abs(diff)).fill(diff > 0 ? "down" : "up"), "enter"];
}

function chatError(chat: HerdrChat): string | undefined {
  if (chat.status === "usage_limited") {
    const reset = chat.usage_limit?.reset_text?.trim();
    if (!reset) return "Usage limit reached";
    const normalized = /^\d+\s*(?:d|h|m|s)\b/i.test(reset) ? `in ${reset}` : reset;
    return `Usage limit reached. Resets ${normalized}`;
  }
  if (chat.status === "disconnected") {
    return chat.disconnected?.command ? `disconnected: ${chat.disconnected.command}` : "disconnected";
  }
  return undefined;
}

/** 把 Herdr 的 transcript 条目转成 Foreman 的统一 Entry */
export function toHerdrEntries(items: HerdrItem[], fallbackAt: Time = 0): Entry[] {
  let cursor = items.map((it) => parseOptionalTime(it.time)).find((t): t is Time => t !== undefined) ?? fallbackAt;
  const entries: Entry[] = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const at = parseTime(item.time, cursor);
    cursor = at;
    if (item.kind === "user") {
      const text = item.text ?? "";
      // 无程序编号且无工具 id 的人工消息补一个稳定非程序 id，确保 transcript.ts 能识别为 humanAt
      const id = extractMessageId(text) ?? item.id ?? `herdr-user:${i}`;
      entries.push({ at, type: "message", id });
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
      if (item.text && (quotaResetAt(item.text, at) !== undefined || FAILURE_NOTICE.test(item.text))) {
        entries.push({ at, type: "error", text: item.text });
      }
      continue;
    }
    if (item.kind === "thinking") continue;
    entries.push({ at, type: "other" });
  }
  return entries;
}
