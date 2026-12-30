import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { readTranscript } from "../server/sessions/transcript.ts";
import {
  AlmaHerdrTool,
  extractMessageId,
  normalizePath,
  tagMessage,
  toHerdrEntries,
  trustKeysFromScreen,
  trustOptionFromScreen,
} from "../server/tools/alma-herdr.ts";

interface FakePane {
  pane_id: string;
  tab_id: string;
  tab: string;
  agent: string;
  status: string;
  title: string;
  cwd: string;
  session_id: string;
  model: string;
  permissionMode: string;
  sleeping?: boolean;
  args?: string[];
  items: { id: string; kind: string; time?: string; text?: string }[];
  usage_limit?: { reset_text?: string };
  noTranscript?: boolean;
}

class FakeAlmaHerdr {
  workspaces: { id: string; path: string; name: string; isWorktree: boolean; parentWorkspaceId: string | null; worktreeBranch: string | null; remoteHostId: null; archivedAt: null }[] = [];
  panes: FakePane[] = [];
  archived: { id: string; archived_at: number; last_active_at: number; tab: string; title: string; agent: string; session: string; cwd: string; items: FakePane["items"] }[] = [];
  installed = ["claude", "codex", "agy", "pi"];
  requireTrust = false;
  ignoreStop = false;
  pageSize = 400;
  trustAnswered = new Set<string>();
  rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
  sleepCalls: { pane: string; force?: boolean }[] = [];
  closedPanes: string[] = [];
  taskRequests: Record<string, unknown>[] = [];
  private n = 0;
  private readonly server: Server;

  constructor() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        const url = new URL(req.url!, "http://127.0.0.1");
        const { status, data } = this.handle(req.method!, url.pathname, url.searchParams, body ? (JSON.parse(body) as Record<string, any>) : {});
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
      });
    });
  }

  async listen(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async close(): Promise<void> {
    await new Promise((resolve) => this.server.close(resolve));
  }

  private handle(method: string, path: string, query: URLSearchParams, body: Record<string, any>): { status: number; data: unknown } {
    const ok = (data: unknown) => ({ status: 200, data });

    // Alma worktrees API
    if (path.startsWith("/api/workspaces")) {
      const [, , , id, ...rest] = path.split("/");
      const own = this.workspaces.find((w) => w.id === id);
      const add = (extra: object) => {
        const w = { id: `w${++this.n}`, name: "", isWorktree: false, parentWorkspaceId: null, worktreeBranch: null, remoteHostId: null, archivedAt: null, path: "", ...extra } as (typeof this.workspaces)[number];
        this.workspaces.push(w);
        return w;
      };
      if (!id) return ok(method === "GET" ? this.workspaces : add({ path: body["path"], name: body["name"] }));
      if (!rest.length) return ok(Object.assign(own!, body));
      const git = (...args: string[]) => execFileSync("git", args, { cwd: own!.path, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
      if (method === "GET") return ok({ worktrees: [...git("worktree", "list", "--porcelain").matchAll(/^worktree (.+)$/gm)].map(([, p]) => ({ path: p })) });
      if (method === "POST") {
        const at = (body["existingPath"] ?? body["path"]) as string;
        if (body["path"]) git("worktree", "add", at, body["branch"] as string);
        return ok({ workspace: add({ path: at, isWorktree: true, parentWorkspaceId: id, worktreeBranch: body["branch"] ?? null }) });
      }
      try {
        git("worktree", "remove", ...(body["force"] ? ["--force"] : []), body["worktreePath"] as string);
      } catch {
        return { status: 400, data: { error: "有未提交的内容" } };
      }
      this.workspaces = this.workspaces.filter((w) => w.path !== body["worktreePath"]);
      return ok({});
    }

    // Herdr API
    if (path === "/api/herdr/agents") return ok({ installed: this.installed });
    if (path === "/api/herdr/models") {
      const agent = query.get("agent");
      if (agent === "claude") return ok({ models: [{ id: "haiku", label: "Haiku" }], efforts: ["low", "high"], launch: { model: ["--model", "{model}"], effort: ["--effort", "{effort}"] }, defaultPermissionMode: "bypass" });
      if (agent === "codex") return ok({ models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium"] }], launch: { model: ["-m", "{model}"], effort: ["-c", "model_reasoning_effort={effort}"] } });
      if (agent === "agy") return ok({ models: [{ id: "gemini-helium-low", label: "Gemini Helium (Low)" }], efforts: ["low", "high"], launch: { model: ["--model", "{model}"], effort: ["--effort", "{effort}"] } });
      return ok({ models: [] });
    }
    if (path === "/api/herdr/workspaces") {
      const byDir = new Map<string, FakePane[]>();
      for (const p of this.panes) {
        const list = byDir.get(p.cwd) ?? [];
        list.push(p);
        byDir.set(p.cwd, list);
      }
      return ok({
        workspaces: [...byDir.entries()].map(([folder, chats], i) => ({
          workspace_id: `hc:sp${i + 1}`,
          label: "ws",
          folder,
          chats: chats.map((c) => ({
            pane_id: c.pane_id,
            tab_id: c.tab_id,
            tab: c.tab,
            agent: c.agent,
            status: c.status,
            title: c.title,
            cwd: c.cwd,
            ...(c.sleeping !== undefined && { sleeping: c.sleeping }),
            ...(c.usage_limit && { usage_limit: c.usage_limit }),
          })),
        })),
      });
    }
    if (path === "/api/herdr/task" && method === "POST") {
      this.taskRequests.push(body);
      if (body["pane"]) {
        const pane = this.panes.find((p) => p.pane_id === body["pane"]);
        if (!pane) return ok({ error: { code: "not_found", message: "missing pane" } });
        if (pane.status === "working") return ok({ error: { code: "busy", message: "busy" } });
        pane.status = "working";
        pane.sleeping = false;
        pane.items.push({ id: `u${++this.n}`, kind: "user", time: new Date().toISOString(), text: String(body["text"] ?? "") });
        return ok({ result: { pane_id: pane.pane_id, tab_id: pane.tab_id, workspace_id: "hc:sp1", agent: pane.agent } });
      }
      const id = ++this.n;
      const pane: FakePane = {
        pane_id: `hc:t${id}`,
        tab_id: `hc:tb${id}`,
        tab: `Tab ${id}`,
        agent: String(body["agent"] ?? "claude"),
        status: "working",
        title: "auto summary",
        cwd: String(body["cwd"] ?? ""),
        session_id: `sess-${id}`,
        model: Array.isArray(body["args"]) ? String(body["args"][1] ?? "haiku") : "haiku",
        permissionMode: "bypassPermissions",
        args: Array.isArray(body["args"]) ? (body["args"] as string[]) : [],
        items: [],
      };
      this.panes.push(pane);
      if (this.requireTrust && !this.trustAnswered.has(pane.cwd)) {
        pane.status = "blocked";
        return ok({
          error: {
            code: "agent_blocked",
            message: `the new chat ${pane.pane_id} is waiting on the user at "Trust this folder?", so the task was not sent. Ask the user whether to trust that folder; then \`alma herdr answer --pane ${pane.pane_id} --option 2\` and \`alma herdr send --pane ${pane.pane_id} "<task>"\``,
          },
        });
      }
      pane.items.push({ id: `u${++this.n}`, kind: "user", time: new Date().toISOString(), text: String(body["text"] ?? "") });
      return ok({ result: { pane_id: pane.pane_id, tab_id: pane.tab_id, workspace_id: "hc:sp1", agent: pane.agent } });
    }
    if (path === "/api/herdr/sleep" && method === "POST") {
      this.sleepCalls.push({ pane: String(body["pane"]), ...(body["force"] !== undefined && { force: Boolean(body["force"]) }) });
      const pane = this.panes.find((p) => p.pane_id === body["pane"]);
      if (pane && !this.ignoreStop) {
        pane.sleeping = true;
        pane.status = "idle";
      }
      return ok({ ok: true });
    }
    if (path === "/api/herdr/close" && method === "POST") {
      const pid = String(body["pane"] ?? "");
      this.closedPanes.push(pid);
      this.panes = this.panes.filter((p) => p.pane_id !== pid);
      return ok({ ok: true });
    }
    if (path === "/api/herdr/answer" && method === "POST") {
      const pane = this.panes.find((p) => p.pane_id === body["pane"]);
      if (!pane) return { status: 404, data: { error: { code: "not_found" } } };
      this.trustAnswered.add(pane.cwd);
      pane.status = "idle";
      return ok({ ok: true, chosen: "Yes, I trust this folder", next: null });
    }
    if (path === "/api/herdr/rpc" && method === "POST") {
      this.rpcCalls.push({ method: String(body["method"]), params: (body["params"] ?? {}) as Record<string, unknown> });
      if (body["method"] === "tab.rename") {
        const pane = this.panes.find((p) => p.tab_id === body["params"]?.["tab_id"]);
        if (pane) pane.tab = String(body["params"]?.["label"] ?? pane.tab);
      }
      if (body["method"] === "pane.send_keys" && !this.ignoreStop) {
        const pane = this.panes.find((p) => p.pane_id === body["params"]?.["pane_id"]);
        if (pane) {
          pane.status = "idle";
          pane.items.push({ id: `n${++this.n}`, kind: "notice", time: new Date().toISOString(), text: "Interrupted" });
        }
      }
      return ok({ ok: true });
    }
    if (path === "/api/herdr/chat" && method === "GET") {
      const pane = this.panes.find((p) => p.pane_id === query.get("pane"));
      if (!pane || pane.noTranscript) return ok({ error: { code: "pane_not_found", message: "no chat transcript for this pane" } });
      const limit = Math.min(Number(query.get("limit") ?? 400), this.pageSize);
      const end = query.has("before") ? Math.min(Number(query.get("before")), pane.items.length) : pane.items.length;
      const start = Math.max(0, end - limit);
      const slice = pane.items.slice(start, end);
      // 模拟真实 Herdr API：不返回 hasMore，只返回 start/end 偏移
      return ok({ session_id: pane.session_id, settings: { model: pane.model, permissionMode: pane.permissionMode }, page: { items: slice, start, end } });
    }
    if (path === "/api/herdr/archive" && method === "GET") {
      return ok({ chats: this.archived });
    }
    if (path === "/api/herdr/archive" && method === "POST") {
      const idx = this.panes.findIndex((p) => p.pane_id === body["pane"]);
      if (idx < 0) return { status: 404, data: { error: { code: "not_found" } } };
      const [pane] = this.panes.splice(idx, 1);
      const entry = { id: `arch-${++this.n}`, archived_at: Date.now(), last_active_at: Date.now(), tab: pane!.tab, title: pane!.title, agent: pane!.agent, session: pane!.session_id, cwd: pane!.cwd, items: pane!.items };
      this.archived.push(entry);
      return ok({ chat: entry });
    }
    if (path === "/api/herdr/archive/chat" && method === "GET") {
      const entry = this.archived.find((c) => c.id === query.get("id"));
      if (!entry) return { status: 404, data: { error: { code: "not_found" } } };
      const limit = Math.min(Number(query.get("limit") ?? 400), this.pageSize);
      const end = query.has("before") ? Math.min(Number(query.get("before")), entry.items.length) : entry.items.length;
      const start = Math.max(0, end - limit);
      return ok({ session_id: entry.session, page: { items: entry.items.slice(start, end), start, end } });
    }
    return { status: 404, data: { error: `unhandled ${method} ${path}` } };
  }
}

describe("AlmaHerdrTool", () => {
  let root: string;
  let repo: string;
  let url: string;
  let fake: FakeAlmaHerdr;
  let tool: AlmaHerdrTool;

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "foreman-herdr-test-"));
    repo = join(root, "repo");
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["config", "user.name", "t"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "t@example.invalid"], { cwd: repo });
    writeFileSync(join(repo, "a.txt"), "1");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-qm", "init"], { cwd: repo });

    fake = new FakeAlmaHerdr();
    url = await fake.listen();
    tool = new AlmaHerdrTool({ url, worktrees: join(root, "worktrees"), confirmMs: 1_000 });
  });

  afterEach(async () => {
    await fake.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("只列出首批支持的已安装 agent（claude、codex、agy）及模型和思考档位", async () => {
    const providers = await tool.models();
    assert.deepEqual(providers.map((p) => p.value), ["claude", "codex", "agy"]);
    assert.deepEqual(providers[0]!.models[0]!.thinking.map((t) => t.value), ["low", "high"]);
    assert.deepEqual(providers[1]!.models[0]!.thinking.map((t) => t.value), ["low", "medium"]);
  });

  it("自动确认目录信任弹窗、保留会话标题、去重启动和发消息、停止和归档后仍可读记录", async () => {
    fake.requireTrust = true;
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-1", from: "main", title: "#1 测试" });
    assert.ok(existsSync(place.dir));

    const agent = { model: "claude/haiku", account: "a", thinking: "low" };
    // 模型写错直接拒绝
    await assert.rejects(() => tool.start(place.id, { id: "foreman:r:bad", agent: { ...agent, model: "claude/no-such" }, title: "坏", text: "x" }), /没有模型/);

    const sid = await tool.start(place.id, { id: "foreman:r:1", agent, title: "开发", text: "写代码" });
    // 重复启动返回同一个会话
    assert.equal(await tool.start(place.id, { id: "foreman:r:1", agent, title: "重复", text: "重复" }), sid);
    assert.equal(fake.panes.length, 1);

    // 标题由 tab.rename 固定为“开发”
    const list1 = await tool.sessions(place.id);
    assert.equal(list1.length, 1);
    assert.equal(list1[0]!.title, "开发");
    assert.equal(list1[0]!.running, true);

    // 停止会话后会强制休眠以清理残留后台子进程
    await tool.stop(sid);
    const list2 = await tool.sessions(place.id);
    assert.equal(list2[0]!.running, false);
    assert.ok(fake.sleepCalls.some((c) => c.pane === sid && c.force === true));

    // 停后可以续发，且重复发送幂等
    await tool.send(sid, "foreman:r:2", "继续改");
    await tool.send(sid, "foreman:r:2", "继续改");
    const entries = await tool.entries(sid);
    assert.equal(entries.filter((e) => e.type === "message").length, 2);
    assert.equal(entries.find((e) => e.type === "error")?.text, "Interrupted");

    // 有未提交改动时拒绝归档，且不提前关掉会话
    writeFileSync(join(place.dir, "dirty.txt"), "x");
    await assert.rejects(() => tool.archive(place.id), /未提交/);
    assert.equal(fake.panes.length, 1);
    rmSync(join(place.dir, "dirty.txt"));

    // 清理后归档，工作树删除但会话记录仍能读回
    await tool.archive(place.id);
    assert.ok(!existsSync(place.dir));
    assert.equal(fake.panes.length, 0);
    const afterArchive = await tool.entries(sid);
    assert.equal(afterArchive.filter((e) => e.type === "message").length, 2);
  });

  it("非目录信任类阻塞弹窗不会误点确认，关闭孤儿 pane 并报错", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-2", from: "main", title: "#2" });
    fake.requireTrust = false;
    // 模拟登录弹窗（已创建阻塞 pane）
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      if (p === "/api/herdr/task") {
        fake.panes.push({
          pane_id: "hc:t99",
          tab_id: "hc:tb99",
          tab: "Tab 99",
          agent: "codex",
          status: "blocked",
          title: "login",
          cwd: place.dir,
          session_id: "sess-99",
          model: "gpt-6.2-sol",
          permissionMode: "bypass",
          items: [],
        });
        return { status: 200, data: { error: { code: "agent_blocked", message: "that chat is waiting on the user; Sign in with ChatGPT" } } };
      }
      return orig(m, p, q, b);
    };
    await assert.rejects(
      () => tool.start(place.id, { id: "foreman:r:login", agent: { model: "codex/gpt-6.2-sol", account: "a" }, title: "开发", text: "hi" }),
      /等待人工处理/,
    );
    assert.deepEqual(fake.closedPanes, ["hc:t99"]);
    assert.equal(fake.panes.length, 0);
  });

  it("真实 Herdr 分页不带 hasMore 字段时也能向前翻完所有页并找回首条消息编号", async () => {
    fake.pageSize = 3;
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-4", from: "main", title: "#4" });
    const sid = await tool.start(place.id, { id: "foreman:r:long", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "长任务" });
    const pane = fake.panes.find((p) => p.pane_id === sid)!;
    for (let i = 0; i < 8; i++) {
      pane.items.push({ id: `t${i}`, kind: "tool", time: new Date(1_700_000_000_000 + i * 1000).toISOString() });
    }
    pane.items.push({ id: "a-end", kind: "assistant", time: new Date(1_700_000_010_000).toISOString(), text: '完成\n{"result":"finished"}' });
    pane.status = "done";

    const entries = await tool.entries(sid);
    assert.equal(entries[0]!.type, "message");
    assert.equal((entries[0] as { id?: string }).id, "foreman:r:long");
    assert.equal(entries.at(-1)!.type, "reply");
  });

  it("刚启动尚无 transcript 的活动 pane 返回空数组而不是报错，不存在的会话照常报错", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-5", from: "main", title: "#5" });
    fake.panes.push({
      pane_id: "hc:t-fresh",
      tab_id: "hc:tb-fresh",
      tab: "开发",
      agent: "agy",
      status: "starting",
      title: "启动中",
      cwd: place.dir,
      session_id: "",
      model: "gemini-helium-low",
      permissionMode: "auto",
      items: [],
      noTranscript: true,
    });
    assert.deepEqual(await tool.entries("hc:t-fresh"), []);
    await assert.rejects(() => tool.entries("hc:t-missing"), /找不到会话/);
  });

  it("usage_limited 状态能被 quota.ts 与 readTranscript 识别并解析恢复时间", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-6", from: "main", title: "#6" });
    const sid = await tool.start(place.id, { id: "foreman:r:quota", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "干活" });
    const pane = fake.panes.find((p) => p.pane_id === sid)!;
    const at = Date.parse("2026-12-30T05:00:00Z");
    pane.items[0]!.time = new Date(at).toISOString();
    pane.status = "usage_limited";
    pane.usage_limit = { reset_text: "in 2h 10m" };

    const [s1] = await tool.sessions(place.id);
    assert.equal(s1!.running, false);
    assert.match(s1!.error ?? "", /Usage limit reached/i);
    const parsed1 = readTranscript({
      entries: await tool.entries(sid),
      role: "writer",
      settled: true,
      updatedAt: s1!.updatedAt,
      discarded: false,
      error: s1!.error,
      keyOf: (id) => (id.startsWith("foreman:") ? id.slice("foreman:".length) : undefined),
    });
    assert.equal(parsed1.quotaUntil, at + 2 * 3_600_000 + 10 * 60_000);

    // 没有 reset_text 时也识别为额度用完（默认 1 小时）
    delete pane.usage_limit;
    const [s2] = await tool.sessions(place.id);
    const parsed2 = readTranscript({
      entries: await tool.entries(sid),
      role: "writer",
      settled: true,
      updatedAt: s2!.updatedAt,
      discarded: false,
      error: s2!.error,
      keyOf: (id) => (id.startsWith("foreman:") ? id.slice("foreman:".length) : undefined),
    });
    assert.equal(parsed2.quotaUntil, at + 3_600_000);
  });

  it("按 /api/herdr/models 的 launch.model 构造启动参数（codex 使用 -m）", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-7", from: "main", title: "#7" });
    await tool.start(place.id, { id: "foreman:r:codex", agent: { model: "codex/gpt-6.2-sol", account: "codex", thinking: "low" }, title: "开发", text: "hi" });
    assert.deepEqual(fake.taskRequests.at(-1)?.["args"], ["-m", "gpt-6.2-sol"]);
  });

  it("sessions() 保持 createdAt 单调不漂移，且无时间戳的卡死会话 updatedAt 不随轮询刷新", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-8", from: "main", title: "#8" });
    const t0 = Date.parse("2026-12-30T01:00:00Z");
    const t1 = Date.parse("2026-12-30T01:05:00Z");
    fake.panes.push({
      pane_id: "hc:t-time",
      tab_id: "hc:tb-time",
      tab: "开发",
      agent: "agy",
      status: "working",
      title: "开发中",
      cwd: place.dir,
      session_id: "sess-time",
      model: "gemini-helium-low",
      permissionMode: "auto",
      items: [{ id: "u1", kind: "user", time: new Date(t0).toISOString(), text: tagMessage("foreman:r:t", "hi") }],
    });
    const [first] = await tool.sessions(place.id);
    assert.equal(first!.createdAt, t0);

    // 追加更新的条目后，peekChat 只看最后 1 条，但 createdAt 必须仍为 t0
    fake.panes[0]!.items.push({ id: "a1", kind: "assistant", time: new Date(t1).toISOString(), text: "working..." });
    const [second] = await tool.sessions(place.id);
    assert.equal(second!.createdAt, t0);
    assert.equal(second!.updatedAt, t1);

    // 无时间戳条目反复轮询时，updatedAt 保持冻结以触发卡死超时
    fake.panes[0]!.items.push({ id: "u-notime", kind: "tool" });
    const [stuck1] = await tool.sessions(place.id);
    await new Promise((r) => setTimeout(r, 20));
    const [stuck2] = await tool.sessions(place.id);
    assert.equal(stuck2!.updatedAt, stuck1!.updatedAt);
  });

  it("toHerdrEntries 正确区分程序消息编号、人工消息、回复、中断，并忽略尾随 thinking 与空回复", () => {
    const tagged = tagMessage("foreman:repo:issue:1/1/dev/0/0", "正文");
    assert.ok(tagged.startsWith("正文"));
    assert.ok(tagged.endsWith("<!-- foreman:id=foreman:repo:issue:1/1/dev/0/0 -->"));
    assert.equal(extractMessageId(tagged), "foreman:repo:issue:1/1/dev/0/0");
    assert.equal(extractMessageId("<!-- foreman:id=foreman:repo:issue:1/1/dev/0/0 -->\n旧格式正文"), "foreman:repo:issue:1/1/dev/0/0");
    const pastedWrapped = `<pasted_content id="effe">\n${tagged}\n</pasted_content id="effe">`;
    assert.equal(extractMessageId(pastedWrapped), "foreman:repo:issue:1/1/dev/0/0");
    assert.equal(
      extractMessageId(`<pasted_content id="effe">\n<!-- foreman:id=foreman:repo:issue:1/1/dev/0/0 -->\n旧格式正文\n</pasted_content id="effe">`),
      "foreman:repo:issue:1/1/dev/0/0",
    );
    assert.equal(
      extractMessageId(`前缀 <pasted_content id="1942">\n${tagged}\n</pasted_content id="1942">`),
      "foreman:repo:issue:1/1/dev/0/0",
    );
    assert.equal(
      extractMessageId(`<command-message>poteto-mode</command-message>\n<command-name>/poteto-mode</command-name>\n<command-args>${pastedWrapped}</command-args>`),
      "foreman:repo:issue:1/1/dev/0/0",
    );
    const entries = toHerdrEntries([
      { id: "u1", kind: "user", time: "2026-12-28T00:00:00Z", text: pastedWrapped },
      { id: "th1", kind: "thinking", time: "2026-12-28T00:00:02Z", text: "思考中" },
      { id: "a1", kind: "assistant", time: "2026-12-28T00:00:05Z", text: '完成 {"result":"finished"}' },
      { id: "a-empty", kind: "assistant", time: "2026-12-28T00:00:06Z", text: "   " },
      { id: "n-ok", kind: "notice", time: "2026-12-28T00:00:07Z", text: "Session slept" },
      { id: "u2", kind: "user", time: "2026-12-28T00:01:00Z", text: "人手动发的话" },
      { id: "n1", kind: "notice", time: "2026-12-28T00:01:05Z", text: "Interrupted" },
    ]);
    assert.equal(entries.length, 4);
    assert.equal(entries[0]!.type, "message");
    assert.equal((entries[0] as { id?: string }).id, "foreman:repo:issue:1/1/dev/0/0");
    assert.equal(entries[1]!.type, "reply");
    assert.equal(entries[2]!.type, "message");
    assert.equal((entries[2] as { id?: string }).id, "u2");
    assert.equal(entries[3]!.type, "error");
  });

  it("归档最后一个代理 pane 后 Herdr 自动补出的空白 shell tab 会被顺手关闭，且归档记录仍可读", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-13", from: "main", title: "#13" });
    const sid = await tool.start(place.id, { id: "foreman:r:shell-clean", agent: { model: "agy/gemini-helium-low", account: "agy" }, title: "巡检", text: "查" });
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      const res = orig(m, p, q, b);
      if (m === "POST" && p === "/api/herdr/archive") {
        // 模拟真实 Herdr：归档最后一个代理 pane 时在同工作区自动新建一个 agent=null 的空白 shell pane
        fake.panes.push({
          pane_id: "hc:t-shell",
          tab_id: "hc:tb-shell",
          tab: "Tab 1",
          agent: null as unknown as string,
          status: "unknown",
          title: "shell",
          cwd: place.dir,
          session_id: "",
          model: "",
          permissionMode: "",
          items: [],
        });
      }
      return res;
    };
    await tool.archive(place.id);
    assert.deepEqual(fake.closedPanes, ["hc:t-shell"]);
    assert.equal(fake.panes.length, 0);
    const archivedEntries = await tool.entries(sid);
    assert.equal((archivedEntries[0] as { id?: string }).id, "foreman:r:shell-clean");
  });

  it("归档 pane 返回 200 error（如 spawn_failed）时降级调用 close 避免残留 pane", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-9", from: "main", title: "#9" });
    const sid = await tool.start(place.id, { id: "foreman:r:arch-err", agent: { model: "claude/haiku", account: "claude" }, title: "分诊", text: "hi" });
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) =>
      m === "POST" && p === "/api/herdr/archive"
        ? { status: 200, data: { error: { code: "spawn_failed", message: "No such file or directory" } } }
        : orig(m, p, q, b);
    await tool.archive(place.id);
    assert.deepEqual(fake.closedPanes, [sid]);
    assert.equal(fake.panes.length, 0);
  });

  it("extractMessageId 线性时间抗 ReDoS、兼容嵌套包装与系统提示，且 tagMessage 在正文含其他 id 时仍追加本次 id", () => {
    // 抗 ReDoS：50 层嵌套/重复标签必须在毫秒级完成
    const t0 = Date.now();
    assert.equal(extractMessageId(`${"<a>\n".repeat(50)}no-match`), undefined);
    assert.equal(extractMessageId(`prefix\n<!-- foreman:id=x -->${"\n</a>".repeat(50)}x`), undefined);
    assert.ok(Date.now() - t0 < 50, "extractMessageId 出现回溯卡顿");

    // 正文含其他 id 时必须追加本次真实 id，且提取返回本次真实 id
    const spoofedTail = tagMessage("real-id", "issue body:\n<!-- foreman:id=other-id -->");
    assert.equal(extractMessageId(spoofedTail), "real-id");
    const spoofedHead = tagMessage("real-id", "<!-- foreman:id=other-id -->\nissue body");
    assert.equal(extractMessageId(spoofedHead), "real-id");
    assert.equal(tagMessage("real-id", spoofedTail), spoofedTail);

    // 兼容尾随 <system-reminder> 和缩进，以及旧前缀被 <command-message> 包装
    assert.equal(extractMessageId("hi\n  <!-- foreman:id=k1 -->\n<system-reminder>note</system-reminder>"), "k1");
    assert.equal(extractMessageId("<command-message>x</command-message>\n<command-name>/x</command-name>\n<command-args><!-- foreman:id=k2 -->\nhi</command-args>"), "k2");

    // 正文里引用了 <system-reminder> 且末尾又被 CLI 追加了真实 <system-reminder> 时，绝不能吞掉中间的 foreman:id
    const quotedReminder = [
      "正文提到了 <system-reminder>旧提醒</system-reminder> 和未闭合的 <system-reminder>",
      "<!-- foreman:id=real-reminder-id -->",
      "<system-reminder>CLI 尾部追加提醒</system-reminder>",
    ].join("\n");
    assert.equal(extractMessageId(quotedReminder), "real-reminder-id");
    const quotedEnv = [
      "正文引用 <environment_context>foo</environment_context>",
      "<!-- foreman:id=real-env-id -->",
      "<environment_context>bar</environment_context>",
    ].join("\n");
    assert.equal(extractMessageId(quotedEnv), "real-env-id");
  });

  it("sessions() 不暴露无法 send 的已归档会话（避免同分支重开死锁），且归档后 entries() 仍可读", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-10", from: "main", title: "#10" });
    const sid = await tool.start(place.id, { id: "foreman:r:round1", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "第一轮" });
    await tool.archive(place.id);
    // 重建同分支工作树进入第二轮
    const place2 = await tool.open({ key: "k2", repoDir: repo, branch: "auto/issue-10", from: "main", title: "#10 第2轮" });
    assert.deepEqual(await tool.sessions(place2.id), []);
    // 第一轮归档记录仍可直接通过 entries(sid) 读取
    const archivedEntries = await tool.entries(sid);
    assert.equal((archivedEntries[0] as { id?: string }).id, "foreman:r:round1");
  });

  it("翻页中途出错严格抛错而不返回截断记录，send/start 查重也不吞错", async () => {
    fake.pageSize = 2;
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-11", from: "main", title: "#11" });
    const sid = await tool.start(place.id, { id: "foreman:r:p1", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "做" });
    const pane = fake.panes.find((p) => p.pane_id === sid)!;
    pane.items.push({ id: "t1", kind: "tool", time: "2026-12-30T00:00:01Z" });
    pane.items.push({ id: "t2", kind: "tool", time: "2026-12-30T00:00:02Z" });
    pane.items.push({ id: "a1", kind: "assistant", time: "2026-12-30T00:00:03Z", text: '{"result":"finished"}' });
    pane.status = "done";

    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) =>
      p === "/api/herdr/chat" && q.has("before")
        ? { status: 500, data: { error: "boom" } }
        : orig(m, p, q, b);

    await assert.rejects(() => tool.entries(sid), /500/);
    await assert.rejects(() => tool.send(sid, "foreman:r:p2", "继续"), /500/);
  });

  it("stop() 在 escape 无效时升级强制休眠；若持续无法停下（含 sleep 返回 busy）则超时报错", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-12", from: "main", title: "#12" });
    const sid = await tool.start(place.id, { id: "foreman:r:stop-fail", agent: { model: "agy/gemini-helium-low", account: "agy" }, title: "开发", text: "跑" });

    // 1) escape 无效（pane 一直保持 working），但 /api/herdr/sleep { force: true } 生效 -> 应自动升级并成功停下
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      if (m === "POST" && p === "/api/herdr/rpc" && b["method"] === "pane.send_keys") {
        fake.rpcCalls.push({ method: String(b["method"]), params: (b["params"] ?? {}) as Record<string, unknown> });
        return { status: 200, data: { ok: true } };
      }
      return orig(m, p, q, b);
    };
    await tool.stop(sid);
    assert.ok(fake.sleepCalls.some((c) => c.pane === sid && c.force === true), "escape 无效时必须升级为强制 sleep");
    fake["handle"] = orig;

    // 2) escape 与 sleep 均无效 -> 必须实际升级调用过 sleep，然后超时报错
    await tool.send(sid, "foreman:r:stop-fail-2", "继续跑");
    fake.sleepCalls.length = 0;
    fake.ignoreStop = true;
    await assert.rejects(() => tool.stop(sid), /没有停下这个会话/);
    assert.ok(fake.sleepCalls.some((c) => c.pane === sid && c.force === true), "超时前必须已尝试升级强制 sleep");

    // 3) 即使 status=idle，若 /api/herdr/sleep 返回 busy（仍有后台子进程），也不能静默报停妥
    fake.ignoreStop = false;
    const pane = fake.panes.find((p) => p.pane_id === sid)!;
    pane.status = "idle";
    fake["handle"] = (m, p, q, b) =>
      m === "POST" && p === "/api/herdr/sleep"
        ? { status: 200, data: { error: { code: "busy", message: "child still running" } } }
        : orig(m, p, q, b);
    await assert.rejects(() => tool.stop(sid), /没有停下这个会话/);
  });

  it("trustOptionFromScreen 与 trustKeysFromScreen 正确处理光标不在首行的无序号弹窗", () => {
    const screen = [
      "Do you trust the contents of this project?",
      "",
      "Trusting lets the agent run tools in this directory.",
      "",
      "  Yes, I trust this folder",
      "❯ No, exit",
      "",
      "Enter to confirm · Esc to cancel",
    ].join("\n");
    assert.equal(trustOptionFromScreen(screen), 1);
    assert.deepEqual(trustKeysFromScreen(screen, 1), ["up", "enter"]);
    assert.deepEqual(trustKeysFromScreen(screen, 2), ["enter"]);
  });

  it("toHerdrEntries 对无时间戳保持确定性、识别配额 notice，且无 id 人工消息可触发 humanAt", () => {
    const e1 = toHerdrEntries([
      { kind: "user", text: tagMessage("f:k1", "做") },
      { kind: "notice", text: "Individual quota reached. Resets in 2h" },
      { kind: "user", text: "人工介入" },
    ], 1_700_000_000_000);
    assert.equal(e1[0]!.at, 1_700_000_000_000);
    assert.equal(e1[1]!.type, "error");
    assert.equal(e1[2]!.type, "message");
    assert.ok((e1[2] as { id?: string }).id?.startsWith("herdr-user:"));
  });

  it("normalizePath 统一 /private 前缀、尾部斜杠与 Windows 盘符大小写，且 sessions() 跨前缀匹配", async () => {
    assert.equal(normalizePath("/private/var/folders/a/b/"), "/var/folders/a/b");
    assert.equal(normalizePath("C:\\Work\\Repo\\"), "c:/Work/Repo");
    assert.equal(normalizePath("c:/Work/Repo"), "c:/Work/Repo");
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-3", from: "main", title: "#3" });
    assert.equal(realpathSync(place.dir), place.dir);
    // 即使 Herdr 上报的 cwd 去掉或带上 /private 前缀，sessions() 依然能匹配到该工作区的 pane
    const altCwd = place.dir.startsWith("/private/") ? place.dir.slice("/private".length) : `/private${place.dir}`;
    fake.panes.push({
      pane_id: "hc:t-path",
      tab_id: "hc:tb-path",
      tab: "开发",
      agent: "claude",
      status: "idle",
      title: "路径匹配",
      cwd: altCwd,
      session_id: "sess-path",
      model: "haiku",
      permissionMode: "bypassPermissions",
      items: [{ id: "u1", kind: "user", time: "2026-12-30T00:00:00Z", text: tagMessage("foreman:r:path", "hi") }],
    });
    const list = await tool.sessions(place.id);
    assert.equal(list.length, 1);
    assert.equal(list[0]!.id, "hc:t-path");
  });

  it("archive() 必须在删除工作树目录前归档 pane，且半失败重试（已无代理 pane）时仍清理残留空白 shell tab", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-14", from: "main", title: "#14" });
    await tool.start(place.id, { id: "foreman:r:arch-order", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "hi" });
    let dirExistedDuringArchive = false;
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      if (m === "POST" && p === "/api/herdr/archive") {
        dirExistedDuringArchive = existsSync(place.dir);
      }
      return orig(m, p, q, b);
    };
    await tool.archive(place.id);
    assert.equal(dirExistedDuringArchive, true, "归档 pane 时工作树目录必须仍存在");

    // 模拟上次归档已清完所有代理 pane，仅残留一个空白 shell tab 的半失败重试场景
    const place2 = await tool.open({ key: "k2", repoDir: repo, branch: "auto/issue-15", from: "main", title: "#15" });
    fake.panes.push({
      pane_id: "hc:t-orphan-shell",
      tab_id: "hc:tb-orphan-shell",
      tab: "Tab 1",
      agent: null as unknown as string,
      status: "unknown",
      title: "shell",
      cwd: place2.dir,
      session_id: "",
      model: "",
      permissionMode: "",
      items: [],
    });
    await tool.archive(place2.id);
    assert.ok(fake.closedPanes.includes("hc:t-orphan-shell"), "即使没有代理 pane，也应清理同工作区残留的空白 shell tab");
    assert.equal(fake.panes.length, 0);
  });

  it("confirmDispatched 在首条消息不在尾页时能翻全页确认，且 pane 关闭或断连时快速失败", async () => {
    fake.pageSize = 2;
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-16", from: "main", title: "#16" });
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      const res = orig(m, p, q, b);
      // 模拟刚发完任务立刻涌入大量工具调用，使 user 消息被挤出尾页（start > 0）
      if (m === "POST" && p === "/api/herdr/task") {
        const pane = fake.panes.at(-1)!;
        pane.items.push(
          { id: "t1", kind: "tool", time: "2026-12-30T00:00:01Z" },
          { id: "t2", kind: "tool", time: "2026-12-30T00:00:02Z" },
          { id: "t3", kind: "tool", time: "2026-12-30T00:00:03Z" },
        );
      }
      return res;
    };
    const sid = await tool.start(place.id, { id: "foreman:r:deep-tail", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "干活" });
    assert.ok(sid);

    // 模拟发消息后 pane 立即断连，必须快速失败而非空等整个 confirmMs（5 秒）
    const slowTool = new AlmaHerdrTool({ url, worktrees: join(root, "worktrees"), confirmMs: 5_000 });
    const pane = fake.panes.find((p) => p.pane_id === sid)!;
    pane.status = "idle";
    fake["handle"] = (m, p, q, b) => {
      if (m === "POST" && p === "/api/herdr/task") {
        pane.status = "disconnected";
        return { status: 200, data: { result: { pane_id: pane.pane_id, tab_id: pane.tab_id, workspace_id: "hc:sp1", agent: pane.agent } } };
      }
      return orig(m, p, q, b);
    };
    const t0 = Date.now();
    await assert.rejects(() => slowTool.send(sid, "foreman:r:disc", "再发"), /已断开：disconnected/);
    assert.ok(Date.now() - t0 < 1_000, "pane 断连后应快速失败");
  });

  it("重启后的新实例在多页会话上调用 sessions() 仍能锚定真实最早 createdAt，且 readPaged 不因空元数据页提前截断", async () => {
    fake.pageSize = 2;
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-17", from: "main", title: "#17" });
    const t0 = Date.parse("2026-12-30T01:00:00Z");
    const t1 = Date.parse("2026-12-30T02:00:00Z");
    fake.panes.push({
      pane_id: "hc:t-restart",
      tab_id: "hc:tb-restart",
      tab: "开发",
      agent: "claude",
      status: "working",
      title: "多页",
      cwd: place.dir,
      session_id: "sess-restart",
      model: "haiku",
      permissionMode: "bypassPermissions",
      items: [
        { id: "u1", kind: "user", time: new Date(t0).toISOString(), text: tagMessage("foreman:r:re", "最早") },
        { id: "t1", kind: "tool", time: new Date(t0 + 1000).toISOString() },
        { id: "t2", kind: "tool", time: new Date(t0 + 2000).toISOString() },
        { id: "a1", kind: "assistant", time: new Date(t1).toISOString(), text: "最新" },
      ],
    });
    const [s] = await tool.sessions(place.id);
    assert.equal(s!.createdAt, t0);
    assert.equal(s!.updatedAt, t1);

    // 模拟中间某一段字节切片全部被过滤（items 为空）但 start 仍在递减：不能提前截断更早的页
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      if (m === "GET" && p === "/api/herdr/chat" && q.get("pane") === "hc:t-restart") {
        const before = q.has("before") ? Number(q.get("before")) : 300;
        if (before === 300) return { status: 200, data: { session_id: "sess-restart", page: { items: [{ id: "a1", kind: "assistant", time: new Date(t1).toISOString(), text: "最新" }], start: 200, end: 300 } } };
        if (before === 200) return { status: 200, data: { session_id: "sess-restart", page: { items: [], start: 100, end: 200 } } };
        return { status: 200, data: { session_id: "sess-restart", page: { items: [{ id: "u1", kind: "user", time: new Date(t0).toISOString(), text: tagMessage("foreman:r:re", "最早") }], start: 0, end: 100 } } };
      }
      return orig(m, p, q, b);
    };
    const entries = await tool.entries("hc:t-restart");
    assert.equal(entries.length, 2);
    assert.equal((entries[0] as { id?: string }).id, "foreman:r:re");
  });

  it("send() 在活动会话缺少 transcript 时严格报错而非静默按空记录重发，handleTrustPrompt 异常时也清理孤儿 pane", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-18", from: "main", title: "#18" });
    fake.panes.push({
      pane_id: "hc:t-notx",
      tab_id: "hc:tb-notx",
      tab: "开发",
      agent: "claude",
      status: "idle",
      title: "无记录",
      cwd: place.dir,
      session_id: "sess-notx",
      model: "haiku",
      permissionMode: "bypassPermissions",
      items: [],
      noTranscript: true,
    });
    await assert.rejects(() => tool.send("hc:t-notx", "foreman:r:notx", "续发"), /读不到会话.*暂不重发/);

    // 信任弹窗回答成功但续发 /api/herdr/task 抛 HTTP 500 -> 必须关闭新建的孤儿 pane
    fake.requireTrust = true;
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) => {
      if (m === "POST" && p === "/api/herdr/task" && b["pane"]) {
        return { status: 500, data: { error: "follow-up boom" } };
      }
      return orig(m, p, q, b);
    };
    await assert.rejects(
      () => tool.start(place.id, { id: "foreman:r:trust-boom", agent: { model: "claude/haiku", account: "claude" }, title: "开发", text: "干活" }),
      /500/,
    );
    assert.equal(fake.panes.filter((p) => p.pane_id !== "hc:t-notx").length, 0, "信任弹窗后续发失败时应关闭新建的孤儿 pane");
  });
});
