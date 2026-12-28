import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { AlmaHerdrTool, extractMessageId, tagMessage, toHerdrEntries } from "../server/tools/alma-herdr.ts";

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
  items: { id: string; kind: string; time: string; text?: string }[];
  usage_limit?: { reset_text?: string };
}

class FakeAlmaHerdr {
  workspaces: { id: string; path: string; name: string; isWorktree: boolean; parentWorkspaceId: string | null; worktreeBranch: string | null; remoteHostId: null; archivedAt: null }[] = [];
  panes: FakePane[] = [];
  archived: { id: string; archived_at: number; last_active_at: number; tab: string; title: string; agent: string; session: string; cwd: string; items: FakePane["items"] }[] = [];
  installed = ["claude", "codex", "agy", "pi"];
  requireTrust = false;
  ignoreStop = false;
  trustAnswered = new Set<string>();
  rpcCalls: { method: string; params: Record<string, unknown> }[] = [];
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
      if (agent === "claude") return ok({ models: [{ id: "haiku", label: "Haiku" }], efforts: ["low", "high"], defaultPermissionMode: "bypass" });
      if (agent === "codex") return ok({ models: [{ id: "gpt-6.2-sol", label: "GPT-6.2-Sol", efforts: ["low", "medium"] }] });
      if (agent === "agy") return ok({ models: [{ id: "gemini-helium-low", label: "Gemini Helium (Low)" }], efforts: ["low", "high"] });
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
            ...(c.usage_limit && { usage_limit: c.usage_limit }),
          })),
        })),
      });
    }
    if (path === "/api/herdr/task" && method === "POST") {
      if (body["pane"]) {
        const pane = this.panes.find((p) => p.pane_id === body["pane"]);
        if (!pane) return ok({ error: { code: "not_found", message: "missing pane" } });
        if (pane.status === "working") return ok({ error: { code: "busy", message: "busy" } });
        pane.status = "working";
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
      if (!pane) return ok({ error: { code: "not_found", message: "no chat transcript" } });
      const limit = Number(query.get("limit") ?? 400);
      const slice = pane.items.slice(-limit);
      return ok({ session_id: pane.session_id, settings: { model: pane.model, permissionMode: pane.permissionMode }, page: { items: slice, hasMore: false, start: 0, end: pane.items.length } });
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
      return ok({ session_id: entry.session, page: { items: entry.items, hasMore: false, start: 0, end: entry.items.length } });
    }
    return { status: 404, data: { error: `unhandled ${method} ${path}` } };
  }
}

describe("AlmaHerdrTool", () => {
  let root: string;
  let repo: string;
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
    const url = await fake.listen();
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

    // 停止会话
    await tool.stop(sid);
    const list2 = await tool.sessions(place.id);
    assert.equal(list2[0]!.running, false);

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

  it("非目录信任类阻塞弹窗不会误点确认，直接报错", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-2", from: "main", title: "#2" });
    fake.requireTrust = false;
    // 模拟登录弹窗
    const orig = fake["handle"].bind(fake);
    fake["handle"] = (m, p, q, b) =>
      p === "/api/herdr/task"
        ? { status: 200, data: { error: { code: "agent_blocked", message: "that chat is waiting on the user; Sign in with ChatGPT" } } }
        : orig(m, p, q, b);
    await assert.rejects(
      () => tool.start(place.id, { id: "foreman:r:login", agent: { model: "codex/gpt-6.2-sol", account: "a" }, title: "开发", text: "hi" }),
      /等待人工处理/,
    );
  });

  it("toHerdrEntries 正确区分程序消息编号、人工消息、回复和中断", () => {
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
    const entries = toHerdrEntries([
      { id: "u1", kind: "user", time: "2026-12-28T00:00:00Z", text: pastedWrapped },
      { id: "a1", kind: "assistant", time: "2026-12-28T00:00:05Z", text: '完成 {"result":"finished"}' },
      { id: "u2", kind: "user", time: "2026-12-28T00:01:00Z", text: "人手动发的话" },
      { id: "n1", kind: "notice", time: "2026-12-28T00:01:05Z", text: "Interrupted" },
    ]);
    assert.equal(entries[0]!.type, "message");
    assert.equal((entries[0] as { id?: string }).id, "foreman:repo:issue:1/1/dev/0/0");
    assert.equal(entries[1]!.type, "reply");
    assert.equal(entries[2]!.type, "message");
    assert.equal((entries[2] as { id?: string }).id, "u2");
    assert.equal(entries[3]!.type, "error");
  });

  it("真实路径标准化不受 /private 前缀影响", async () => {
    const place = await tool.open({ key: "k", repoDir: repo, branch: "auto/issue-3", from: "main", title: "#3" });
    assert.equal(realpathSync(place.dir), place.dir);
  });
});
