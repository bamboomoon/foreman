import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { sameWorktreePath } from "../server/tools/alma-worktrees.ts";
import { AlmaTool, toEntries } from "../server/tools/alma.ts";

const AT = "2026-12-25T00:00:00.000Z";
const T0 = Date.parse(AT);
type Row = Parameters<typeof toEntries>[0][number];
const row = (role: string, parts: object[], metadata: object = {}, extra: object = {}): Row =>
  ({ id: "row", message: { role, parts }, metadata, createdAt: AT, updatedAt: "2026-12-25T01:00:00.000Z", ...extra }) as Row;
const text = (value: string) => ({ type: "text", text: value });
const DONE = { turnEndReason: "end_turn", usage: { streamingDurationMs: 5000 } };

interface FakeThread { id: string; title: string; model: string; workspaceId: string | null; reasoningEffort: string | null; metadata: object | null; createdAt: string; updatedAt: string }

/** 照实测行为做的假 Alma：建线程时丢掉标记，WebSocket 没有答复，工作树用真的 git */
class FakeAlma {
  workspaces: { id: string; path: string; name: string; isWorktree: boolean; parentWorkspaceId: string | null; worktreeBranch: string | null; remoteHostId: null; archivedAt: null }[] = [];
  threads: FakeThread[] = [];
  rows = new Map<string, Row[]>();
  busy = new Set<string>();
  refuse: string | undefined;
  deaf = false;
  private n = 0;
  private readonly server: Server;
  private readonly sockets = new Set<Socket>();

  constructor() {
    this.server = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => (body += String(chunk)));
      req.on("end", () => {
        const { status, data } = this.handle(req.method!, req.url!.split("?")[0]!, body ? (JSON.parse(body) as Record<string, any>) : {});
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
      });
    });
    this.server.on("upgrade", (req, socket: Socket) => {
      this.sockets.add(socket);
      const accept = createHash("sha1").update(`${req.headers["sec-websocket-key"]}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64");
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      socket.on("error", () => {});
      socket.on("data", (chunk) => {
        const frame = chunk as Buffer;
        if ((frame[0]! & 15) === 8) return void socket.end(Buffer.from([0x88, 0]));
        const short = frame[1]! & 127;
        const at = short === 126 ? 4 : 2;
        const size = short === 126 ? frame.readUInt16BE(2) : short;
        const mask = frame.subarray(at, at + 4);
        const payload = Buffer.from(frame.subarray(at + 4, at + 4 + size).map((b, i) => b ^ mask[i % 4]!)).toString();
        const reply = this.command(JSON.parse(payload) as { type: string; data: Record<string, any> });
        if (reply) socket.write(Buffer.concat([Buffer.from([0x81, Buffer.byteLength(reply)]), Buffer.from(reply)]));
      });
    });
  }
  async listen() {
    await new Promise<void>((resolve) => this.server.listen(0, "127.0.0.1", resolve));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async close() {
    for (const socket of this.sockets) socket.destroy();
    await new Promise((resolve) => this.server.close(resolve));
  }

  private command({ type, data }: { type: string; data: Record<string, any> }): string | undefined {
    if (this.refuse) return JSON.stringify({ type: "error", data: { error: this.refuse } });
    if (this.deaf) return undefined;
    const thread = this.threads.find((t) => t.id === data["threadId"])!;
    if (type === "stop_generation") this.busy.delete(thread.id);
    else {
      this.busy.add(thread.id);
      this.rows.get(thread.id)!.push(row("user", data["userMessage"].parts, data["userMessageMetadata"]));
    }
    return undefined;
  }

  private handle(method: string, path: string, body: Record<string, any>): { status: number; data: unknown } {
    const ok = (data: unknown) => ({ status: 200, data });
    const [, , kind, id, ...rest] = path.split("/");
    if (kind === "models") {
      return ok({
        data: [
          { providerId: "claude", id: "opus", capabilities: { reasoningLevels: ["low", "high"] } },
          { providerId: "antigravity-acp", providerName: "Antigravity CLI (ACP)", id: "gemini-4-neon", name: "Gemini Neon", capabilities: { reasoningLevels: ["low", "high"] } },
        ],
      });
    }
    if (kind === "workspaces") {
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
      const removed = this.workspaces.find((w) => w.path === body["worktreePath"]);
      for (const thread of this.threads) {
        if (thread.workspaceId === removed?.id) thread.workspaceId = thread.title === "已移动" ? "other" : null;
      }
      this.workspaces = this.workspaces.filter((w) => w.path !== body["worktreePath"]);
      return ok({});
    }
    if (!id) {
      if (method === "GET") return ok(this.threads);
      const thread = { id: `t${++this.n}`, reasoningEffort: null, createdAt: AT, updatedAt: AT, ...body, metadata: null } as FakeThread;
      this.threads.push(thread);
      this.rows.set(thread.id, []);
      return ok(thread);
    }
    if (rest[0] === "messages") return ok(this.rows.get(id));
    if (rest[0] === "run-status") return ok({ busy: this.busy.has(id), state: this.busy.has(id) ? "running" : "idle" });
    const thread = this.threads.find((t) => t.id === id)!;
    return ok(method === "PUT" ? Object.assign(thread, body) : thread);
  }
}

describe("Alma 会话记录", () => {
  it("一轮回复拆开，正常结束的最后一条是回复，忽略尾随 reasoning", () => {
    assert.deepEqual(
      toEntries([row("user", [text("做")], { optimisticId: "k" }), row("assistant", [{ type: "step-start" }, { type: "reasoning" }, { type: "tool-Bash" }, text("好"), text(" "), { type: "reasoning" }], DONE)]),
      [
        { at: T0, type: "message", id: "k" },
        { at: T0, type: "other" },
        { at: T0 + 5000, type: "reply", text: "好" },
      ],
    );
  });
  it("工作树路径比对兼容 Windows 斜杠方向与盘符大小写", () => {
    assert.equal(sameWorktreePath("C:\\Work\\Trees\\auto-issue-1\\", "c:/Work/Trees/auto-issue-1"), true);
    assert.equal(sameWorktreePath("C:\\Work\\Trees\\a", "c:/Work/Trees/b"), false);
  });
  it("被停掉或断掉的以错误收尾，并带上最后那段话", () => {
    for (const metadata of [{ stopped: true }, {}, { turnEndReason: "length" }]) {
      assert.deepEqual(toEntries([row("assistant", [text("写到一半")], metadata)]).map((e) => (e.type === "error" ? e.text : e.type)), ["reply", "写到一半"]);
    }
    assert.equal(toEntries([row("assistant", [])]).at(-1)!.type, "error");
  });
  it("人发的消息有编号但不是程序的，子代理的消息不算", () => {
    assert.deepEqual(toEntries([row("user", [text("人")]), row("user", [text("子")], {}, { parentToolCallId: "x" })]), [{ at: T0, type: "message", id: "row" }]);
  });
});

describe("Alma 适配器", () => {
  let root: string;
  let repo: string;
  let alma: FakeAlma;
  let tool: AlmaTool;
  const sh = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const request = (branch = "auto/issue-1") => ({ key: "k", repoDir: repo, branch, from: "origin/main", title: "#1 登录" });
  const start = (id = "k", model = "claude/opus", thinking = "high") => tool.start("w", { id, agent: { model, thinking, account: "claude" }, title: "开发", text: "做".repeat(100) });

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "foreman-alma-test-")));
    repo = join(root, "repo");
    sh(root, "init", "--bare", "-b", "main", "origin.git");
    sh(root, "clone", "origin.git", "repo");
    sh(repo, "config", "user.name", "t");
    sh(repo, "config", "user.email", "t@example.invalid");
    sh(repo, "checkout", "-B", "main");
    for (const file of ["a", "b"]) {
      writeFileSync(join(repo, file), file);
      sh(repo, "add", "-A");
      sh(repo, "commit", "-m", file);
    }
    sh(repo, "push", "origin", "main");
    // 主目录落后一个提交
    sh(repo, "reset", "--hard", "HEAD~1");
    alma = new FakeAlma();
    tool = new AlmaTool({ url: await alma.listen(), worktrees: join(root, "trees"), confirmMs: 600 });
  });
  afterEach(async () => {
    await alma.close();
    rmSync(root, { recursive: true, force: true });
  });

  it("列出模型和思考档位", async () => {
    const [claude, agy] = await tool.models();
    assert.equal(claude!.value, "claude");
    assert.deepEqual(claude!.models.map((m) => [m.value, m.thinking.map((t) => t.value)]), [["opus", ["low", "high"]]]);
    assert.equal(agy!.value, "antigravity");
    assert.deepEqual(agy!.models.map((m) => [m.value, m.label]), [["gemini-4-neon", "Gemini Neon"]]);
  });
  it("antigravity 别名映射到 Alma 的 antigravity-acp，并兼容原名", async () => {
    const id = await start("k-alias", "antigravity/gemini-4-neon", "high");
    assert.equal(alma.threads.at(-1)!.model, "antigravity-acp:gemini-4-neon");
    const [session] = await tool.sessions("w");
    assert.equal(session!.id, id);
    assert.equal(session!.model, "antigravity/gemini-4-neon");
    await start("k-raw", "antigravity-acp/gemini-4-neon", "low");
    assert.equal(alma.threads.at(-1)!.model, "antigravity-acp:gemini-4-neon");
  });
  it("工作树从指定的起点开始，重复建返回原来的", async () => {
    const place = await tool.open(request());
    assert.equal(sh(place.dir, "rev-parse", "HEAD"), sh(repo, "rev-parse", "origin/main"));
    assert.equal(sh(place.dir, "branch", "--show-current"), "auto/issue-1");
    assert.equal(alma.workspaces.at(-1)!.name, "#1 登录");
    assert.deepEqual(await tool.open(request()), place);
    assert.deepEqual(await tool.places(), [place]);
  });
  it("工作树建好了却没登记上，认回来", async () => {
    const { dir } = await tool.open(request());
    alma.workspaces = alma.workspaces.filter((w) => !w.isWorktree);
    assert.equal((await tool.open(request())).dir, dir);
  });
  it("上次只建了分支，主干又走了，仍从最新的起点开始", async () => {
    sh(repo, "branch", "auto/issue-1", "main");
    const { dir } = await tool.open(request());
    assert.equal(sh(dir, "rev-parse", "HEAD"), sh(repo, "rev-parse", "origin/main"));
  });
  it("本地分支有自己的提交时不动它", async () => {
    sh(repo, "commit", "--allow-empty", "-m", "own");
    sh(repo, "branch", "auto/issue-1");
    const own = sh(repo, "rev-parse", "HEAD");
    assert.equal(sh((await tool.open(request())).dir, "rev-parse", "HEAD"), own);
  });
  it("有未提交内容时归档报错，内容还在", async () => {
    const place = await tool.open(request());
    writeFileSync(join(place.dir, "new"), "x");
    await assert.rejects(tool.archive(place.id), /未提交/);
    assert.ok(existsSync(join(place.dir, "new")), basename(place.dir));
    rmSync(join(place.dir, "new"));
    await tool.archive(place.id);
    assert.deepEqual(await tool.places(), []);
  });

  it("归档成功后只有失去项目的分诊及定时任务会话归回原项目", async () => {
    const place = await tool.open(request());
    const parent = alma.workspaces.find((w) => w.id === place.id)!.parentWorkspaceId;
    const keys = ["triage:1/123/main/0", "triage:1/123/fallback/0", "job:qa/123", "issue:1/1/dev", "job:other/123", ""];
    for (const [i, key] of keys.entries()) {
      alma.threads.push({ id: String(i), title: i === 4 ? "已移动" : "对话", model: "m", workspaceId: place.id,
        reasoningEffort: null, metadata: key ? { foreman: `foreman:o/r:${key}` } : null, createdAt: AT, updatedAt: AT });
    }
    writeFileSync(join(place.dir, "dirty"), "x");
    await assert.rejects(tool.archive(place.id), /未提交/);
    assert.ok(alma.threads.every((t) => t.workspaceId === place.id));
    rmSync(join(place.dir, "dirty"));
    await tool.archive(place.id);
    assert.ok(parent);
    assert.deepEqual(alma.threads.map((t) => t.workspaceId), [parent, parent, parent, null, "other", null]);
  });

  it("重复启动返回原来的", async () => {
    const id = await start();
    assert.equal(await start(), id);
    assert.equal(alma.threads.length, 1);
    assert.equal(alma.rows.get(id)!.length, 1);
    const [session] = await tool.sessions("w");
    assert.deepEqual([session!.running, session!.model, session!.title], [true, "claude/opus", "开发"]);
  });
  it("线程建好了消息没发出去，下次接着用同一个", async () => {
    alma.deaf = true;
    await assert.rejects(start(), /没有收下消息/);
    alma.deaf = false;
    await start();
    assert.equal(alma.threads.length, 1);
  });
  it("模型或档位不对就不启动", async () => {
    await assert.rejects(start("k", "claude/nope"), /没有模型/);
    await assert.rejects(start("k", "claude/opus", "max"), /思考档位/);
    assert.equal(alma.threads.length, 0);
  });
  it("还在跑时不发新活，停下后可以，同一个编号只发一次", async () => {
    const id = await start();
    await assert.rejects(tool.send(id, "k2", "改"), /还在跑/);
    await tool.stop(id);
    await tool.send(id, "k2", "改");
    await tool.stop(id);
    await tool.send(id, "k2", "改");
    assert.equal(alma.rows.get(id)!.length, 2);
  });
  it("停不下来、被拒绝都报错", async () => {
    const id = await start();
    alma.deaf = true;
    await assert.rejects(tool.stop(id), /没有停下/);
    alma.refuse = "坏了";
    await assert.rejects(tool.stop(id), /坏了/);
  });
});

describe("alma-worktrees", () => {
  it("sameWorktreePath 统一 macOS /private 前缀与 Windows 路径格式", () => {
    assert.equal(sameWorktreePath("/private/tmp/a/", "/tmp/a"), true);
    assert.equal(sameWorktreePath("/private/var/folders/x", "/var/folders/x/"), true);
    assert.equal(sameWorktreePath("C:\\Work\\Repo\\", "c:/Work/Repo"), true);
  });
});
