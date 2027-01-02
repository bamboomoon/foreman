import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import type { Snapshot } from "../server/forge/forge.ts";
import type { Agent } from "../server/model.ts";
import { Records } from "../server/records.ts";
import { formatPickedScript } from "../server/sessions/hook.ts";
import { LocalSessions } from "../server/sessions/local.ts";
import type { Launch, RunMark } from "../server/sessions/sessions.ts";
import type { Entry } from "../server/sessions/transcript.ts";
import type { Place, PlaceRequest, Tool, ToolSession } from "../server/tools/tool.ts";

const sh = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const AGENT: Agent = { model: "claude/opus", account: "claude" };

/** 假的编程工具：工作树是真的，会话是假的，也不替程序去重 */
class FakeTool implements Tool {
  readonly root: string;
  readonly open_: (Place & { repo: string })[] = [];
  readonly list: (ToolSession & { place: string; log: Entry[] })[] = [];
  /** 会话开出来了，但答复丢了 */
  loseReply = false;
  /** 不听话，检出别的分支 */
  wrongBranch = false;
  /** 不听话，从别的提交开始 */
  wrongStart: string | undefined;
  constructor(root: string) {
    this.root = root;
  }
  async models() {
    return [];
  }
  link() {
    return "";
  }
  async places() {
    return this.open_.map(({ id, dir }) => ({ id, dir }));
  }
  async open({ repoDir, branch, from }: PlaceRequest) {
    const id = `w${this.open_.length + 1}`;
    const dir = join(this.root, id);
    if (this.wrongBranch) sh(repoDir, "worktree", "add", "-b", "other", dir, "origin/main");
    else if (from) sh(repoDir, "worktree", "add", "--no-track", "-b", branch, dir, this.wrongStart ?? from);
    else sh(repoDir, "worktree", "add", dir, branch);
    this.open_.push({ id, dir, repo: repoDir });
    return { id, dir };
  }
  async archive(place: string) {
    const [found] = this.open_.splice(this.open_.findIndex((p) => p.id === place), 1);
    sh(found!.repo, "worktree", "remove", found!.dir);
  }
  async sessions(place: string) {
    return this.list.filter((s) => s.place === place).map(({ place: _place, log: _log, ...s }) => ({ ...s }));
  }
  async entries(session: string) {
    return [...this.get(session).log];
  }
  lastPrompt = "";
  async start(place: string, { id, agent, title, text }: { id: string; agent: Agent; title: string; text: string }) {
    this.lastPrompt = text;
    const session = this.add(place, title, agent.model);
    this.message(session, id);
    if (this.loseReply) throw new Error("没等到答复");
    return session;
  }
  async send(session: string, id: string) {
    this.message(session, id);
    if (this.loseReply) throw new Error("没等到答复");
  }
  async stop(session: string) {
    this.get(session).running = false;
  }

  get(session: string) {
    return this.list.find((s) => s.id === session)!;
  }
  add(place: string, title = "人开的", model = "x") {
    const id = `s${this.list.length + 1}`;
    this.list.push({ id, place, title, model, running: false, createdAt: Date.now(), updatedAt: Date.now(), version: "0", log: [] });
    return id;
  }
  message(session: string, id: string) {
    this.get(session).log.push({ at: Date.now(), type: "message", id });
    this.get(session).running = true;
  }
  reply(session: string, text: string) {
    const s = this.get(session);
    s.log.push({ at: Date.now(), type: "reply", text });
    s.running = false;
    s.version += "1";
  }
}

let root: string;
let repo: string;
let tool: FakeTool;
const logs: string[] = [];
const dataDir = () => join(root, "data");
const sessions = () => new LocalSessions(tool, new Records(dataDir(), (m) => logs.push(m)), { repo: "o/r", trunk: "main", dir: repo });
const snapshot = (n = 1, extra: Partial<Snapshot> = {}): Snapshot => ({
  task: { ref: `issue:${n}`, project: "o/r", claims: [{ id: 1, machine: "m", round: 1, since: 0, fresh: true }], journal: [], notes: {} } as unknown as Snapshot["task"],
  title: "登录", url: "", branch: `auto/issue-${n}`, upstream: [], ...extra,
});
const dev = (key = "issue:1/1/dev/0/0", extra: Partial<Launch> = {}): Launch => ({ key, role: "writer", agent: AGENT, title: "开发", text: "做", ...extra });
const push = (branch: string, file: string) => {
  sh(repo, "checkout", "-q", "-B", branch, "origin/main");
  writeFileSync(join(repo, file), file);
  sh(repo, "add", "-A");
  sh(repo, "commit", "-m", file);
  sh(repo, "push", "origin", branch);
  const head = sh(repo, "rev-parse", "HEAD");
  sh(repo, "checkout", "-q", "main");
  return head;
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "foreman-sessions-"));
  repo = join(root, "repo");
  sh(root, "init", "--bare", "-b", "main", "origin.git");
  sh(root, "clone", "origin.git", "repo");
  sh(repo, "config", "user.name", "t");
  sh(repo, "config", "user.email", "t@example.invalid");
  sh(repo, "checkout", "-B", "main");
  writeFileSync(join(repo, "a.txt"), "1");
  sh(repo, "add", "-A");
  sh(repo, "commit", "-m", "1");
  sh(repo, "push", "origin", "main");
  tool = new FakeTool(root);
  logs.length = 0;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const begun = async () => {
  const s = sessions();
  await s.refresh();
  await s.prepareBase(snapshot());
  await s.start(snapshot(), dev());
  return s;
};

describe("本机会话", () => {
  it("建工作区、开会话、读出结果", async () => {
    const s = await begun();
    assert.deepEqual(await s.refs(), ["issue:1"]);
    let { local, base } = await s.read(snapshot());
    assert.deepEqual(local.workspace, { clean: true, base: "ready" });
    assert.deepEqual(base, { target: "main", unmerged: [] });
    assert.equal(local.sessions[0]!.state, "running");
    assert.deepEqual(local.sessions[0]!.turns, [{ key: "issue:1/1/dev/0/0" }]);
    tool.reply("s1", '好\n{"result":"finished"}');
    ({ local } = await s.read(snapshot()));
    assert.equal(local.sessions[0]!.state, "ended");
    assert.deepEqual(local.sessions[0]!.turns[0]!.outcome, { kind: "finished" });
  });

  it("工作树同步后核验增量起点，无法比较时改发全量提示词", async () => {
    const s = await begun();
    const head = sh(tool.open_[0]!.dir, "rev-parse", "HEAD");
    for (const from of [head, "0".repeat(40)]) {
      await s.start(snapshot(), dev(`issue:1/1/review/0/${head}/first/${from}/0`, {
        role: "review", head, text: "增量", delta: { from, fullText: "全量" },
      }));
      assert.equal(tool.lastPrompt, from === head ? "增量" : "全量");
    }
  });

  it("审核会话的角色、审核者和待审提交都认得出", async () => {
    const s = await begun();
    const head = sh(tool.open_[0]!.dir, "rev-parse", "HEAD");
    await s.start(snapshot(), dev(`issue:1/1/review/0/${head}/first/carbon/0`, { role: "review", reviewer: "carbon", head }));
    const review = (await s.read(snapshot())).local.sessions[1]!;
    assert.deepEqual([review.role, review.reviewer, review.head], ["review", "carbon", head]);
    await assert.rejects(s.start(snapshot(), dev("issue:1/1/review/0/x/first/b/0", { head: "0".repeat(40) })), /待审提交/);
  });

  it("会话开出来却没等到答复，再派同一件活不会开第二个", async () => {
    const s = sessions();
    await s.refresh();
    await s.prepareBase(snapshot());
    tool.loseReply = true;
    await assert.rejects(s.start(snapshot(), dev()));
    tool.loseReply = false;
    await sessions().start(snapshot(), dev());
    assert.equal(tool.list.length, 1);
  });

  it("消息发出去却没等到答复，再发同一条不会重复", async () => {
    const s = await begun();
    tool.reply("s1", "好");
    tool.loseReply = true;
    await assert.rejects(s.send(snapshot(), "s1", "issue:1/1/rework/0/0/0", "改"));
    tool.loseReply = false;
    await sessions().send(snapshot(), "s1", "issue:1/1/rework/0/0/0", "改");
    assert.equal(tool.get("s1").log.filter((e) => e.type === "message").length, 2);
  });

  it("工具记录读不回消息编号时，阻止对同一个 key 重复启动或重复发送", async () => {
    const s = await begun();
    // 模拟工具没保留程序消息编号（只剩下工具自己的消息 id）
    tool.get("s1").log[0] = { at: Date.now(), type: "message", id: "tool-uuid-1" };
    await assert.rejects(sessions().start(snapshot(), dev()), /阻止重复启动/);
    assert.equal(tool.list.length, 1);

    tool.reply("s1", "好");
    await s.send(snapshot(), "s1", "issue:1/1/rework/0/0/0", "改");
    const lastIdx = tool.get("s1").log.length - 1;
    tool.get("s1").log[lastIdx] = { at: Date.now(), type: "message", id: "tool-uuid-2" };
    await assert.rejects(sessions().send(snapshot(), "s1", "issue:1/1/rework/0/0/0", "改"), /阻止重复发送/);
    assert.equal(tool.get("s1").log.filter((e) => e.type === "message").length, 2);

    // 原会话已不在工具里（如切工具或被删除）时，允许重新启动
    tool.list.splice(0, 1);
    await sessions().start(snapshot(), dev());
    assert.equal(tool.list.length, 1);
  });

  it("本机记录丢了，能认回工作区和会话，人开的不碰", async () => {
    await begun();
    const [place] = tool.open_;
    const head = sh(place!.dir, "rev-parse", "HEAD");
    await sessions().start(snapshot(), dev(`issue:1/1/review/0/${head}/first/carbon/0`, { role: "review", reviewer: "carbon", head }));
    // 人在自己的工作区里检出了另一张单的分支
    const mine = await tool.open({ key: "", repoDir: repo, branch: "auto/issue-2", from: "origin/main", title: "" });
    tool.message(tool.add(mine.id), "app-1");
    rmSync(dataDir(), { recursive: true });

    const s = sessions();
    await s.refresh();
    assert.deepEqual(await s.refs(), ["issue:1"]);
    assert.deepEqual((await s.read(snapshot())).local.sessions.map((x) => [x.role, x.reviewer]), [["writer", undefined], ["review", "carbon"]]);
    assert.equal((await s.read(snapshot(2))).local.workspace, undefined);
  });

  it("记录文件坏了就改名留着，重新认", async () => {
    await begun();
    writeFileSync(join(dataDir(), "records.json"), "{坏");
    const s = sessions();
    await s.refresh();
    assert.deepEqual(await s.refs(), ["issue:1"]);
    assert.equal(readFileSync(join(dataDir(), "records.json.bad"), "utf8"), "{坏");
    assert.equal(logs.length, 1);
  });

  it("工具给错分支或起点就不开工", async () => {
    const s = sessions();
    await s.refresh();
    tool.wrongBranch = true;
    await assert.rejects(s.prepareBase(snapshot()), /应该是 auto\/issue-1/);
    assert.equal((await s.read(snapshot())).local.workspace, undefined);
    tool.wrongBranch = false;
    tool.wrongStart = sh(repo, "rev-parse", "origin/main");
    const commit = push("auto/issue-9", "b.txt");
    await s.refresh();
    await assert.rejects(s.prepareBase(snapshot(2, { upstream: [{ number: 9, branch: "auto/issue-9", commit }] })), /不是从 auto\/issue-9/);
  });

  it("从前置分支开工，前置的提交在里面", async () => {
    const commit = push("auto/issue-9", "b.txt");
    const s = sessions();
    await s.refresh();
    await s.prepareBase(snapshot(1, { upstream: [{ number: 9, branch: "auto/issue-9", commit }] }));
    assert.deepEqual((await s.read(snapshot())).base, { target: "auto/issue-9", unmerged: [] });
    assert.ok(existsSync(join(tool.open_[0]!.dir, "b.txt")));
  });

  it("停掉算崩溃，再派新活后那次停止不算；作废的结论也算崩溃", async () => {
    const s = await begun();
    await s.stop("s1");
    let [session] = (await s.read(snapshot())).local.sessions;
    assert.ok(session!.stopRequestedAt);
    assert.equal(session!.turns[0]!.outcome!.kind, "crashed");
    await new Promise((resolve) => setTimeout(resolve, 5));
    await s.send(snapshot(), "s1", "issue:1/1/dev/0/1", "继续");
    [session] = (await s.read(snapshot())).local.sessions;
    assert.equal(session!.stopRequestedAt, undefined);
    tool.reply("s1", '{"result":"finished"}');
    await s.discard(snapshot(), ["s1"], sh(tool.open_[0]!.dir, "rev-parse", "HEAD"));
    assert.equal((await s.read(snapshot())).local.sessions[0]!.turns.at(-1)!.outcome!.kind, "crashed");
  });

  it("额度记在派活时的账号上，并透传 quotaUntil；resume 发送不带前缀的继续且不计入 humanAt", async () => {
    const s = await begun();
    tool.reply("s1", "Usage limit reached");
    const { local, quota } = await s.read(snapshot());
    assert.equal(local.sessions[0]!.state, "quota");
    assert.equal(local.sessions[0]!.quotaUntil, quota["claude"]);
    assert.deepEqual(Object.keys(quota), ["claude"]);

    await s.resume("s1");
    const msgs = tool.get("s1").log.filter((e) => e.type === "message");
    assert.equal(msgs.length, 2);
    assert.match(msgs[1]!.id!, /^resume:/);
    const after = (await s.read(snapshot())).local.sessions[0]!;
    assert.equal(after.state, "running");
    assert.equal(after.quotaUntil, undefined);
    assert.equal(after.humanAt, undefined);
    assert.equal(after.turns.length, 1);

    // 停掉后旧限额记录仍留在 observed.quota，手动清除后忽略旧错误，新错误仍会生效
    tool.reply("s1", "Usage limit reached");
    await s.stop("s1");
    assert.ok((await s.read(snapshot())).quota["claude"] !== undefined);
    const rec = new Records(dataDir(), (m) => logs.push(m));
    rec.clearQuota("claude", Date.now() + 1000);
    const sAfter = new LocalSessions(tool, rec, { repo: "o/r", trunk: "main", dir: repo });
    assert.equal((await sAfter.read(snapshot())).quota["claude"], undefined);
  });

  it("归档后忘掉这张单；有未提交内容时归档失败，记录还在", async () => {
    const s = await begun();
    const { dir } = tool.open_[0]!;
    writeFileSync(join(dir, "new.txt"), "x");
    const kept = tool.archive.bind(tool);
    tool.archive = async (id) => {
      if (existsSync(join(dir, "new.txt"))) throw new Error("有未提交的内容");
      await kept(id);
    };
    await assert.rejects(s.archive(snapshot()));
    assert.deepEqual(await s.refs(), ["issue:1"]);
    rmSync(join(dir, "new.txt"));
    await s.archive(snapshot());
    assert.deepEqual(await s.refs(), []);
    const saved = JSON.parse(readFileSync(join(dataDir(), "records.json"), "utf8")) as Record<string, unknown>;
    assert.deepEqual([saved["places"], saved["sessions"], saved["sent"]], [[], {}, {}]);
  });

  it("定时任务：只认程序开的会话，收尾后不再出现；失败保留工作区并在下次启动前清理干净的旧工作区", async () => {
    const s = sessions();
    await s.refresh();
    const run: RunMark = { job: "qa", name: "每日 QA", issue: 5, slot: 1000, head: "h", timeout: 1 };
    await s.startRun(run, "auto/qa-1", { agent: AGENT, title: "QA", text: "查" });
    tool.add("w1");
    const [found, ...rest] = await s.runs();
    assert.equal(rest.length, 0);
    assert.deepEqual([found!.mark, found!.session!.id, found!.clean], [run, "s1", true]);
    assert.deepEqual(await s.refs(), []);

    // sendRun 按 key 去重
    await s.sendRun("s1", "job:qa/1000/retry/1", "继续");
    await s.sendRun("s1", "job:qa/1000/retry/1", "继续");
    assert.equal(tool.get("s1").log.filter((e) => e.type === "message").length, 2);

    // 失败收尾时保留工作区供排查，不再出现在 runs 里，但出现在 failedRuns 里
    await s.settleRun(found!, { keep: true });
    assert.deepEqual(await s.runs(), []);
    assert.equal(tool.open_.length, 1);
    const failed = await s.failedRuns();
    assert.deepEqual(failed["qa"], { slot: 1000, workspaceId: "w1", sessionId: "s1" });

    // 下一次启动同一任务时，自动归档干净的旧失败工作区
    const run2: RunMark = { job: "qa", name: "每日 QA", issue: 5, slot: 2000, head: "h", timeout: 1 };
    await s.startRun(run2, "auto/qa-2", { agent: AGENT, title: "QA 2", text: "查 2" });
    assert.equal(tool.open_.length, 1);
    assert.equal(sh(tool.open_[0]!.dir, "branch", "--show-current"), "auto/qa-2");
    assert.deepEqual(await s.failedRuns(), {});

    // 再次失败保留，但工作区里有未提交改动：下次启动时保护代码不归档
    const [found2] = await s.runs();
    await s.settleRun(found2!, { keep: true });
    const dirtyDir = tool.open_[0]!.dir;
    writeFileSync(join(dirtyDir, "dirty.txt"), "keep me");
    const run3: RunMark = { job: "qa", name: "每日 QA", issue: 5, slot: 3000, head: "h", timeout: 1 };
    await s.startRun(run3, "auto/qa-3", { agent: AGENT, title: "QA 3", text: "查 3" });
    assert.equal(tool.open_.length, 2);
    assert.ok(existsSync(join(dirtyDir, "dirty.txt")));
    const [found3] = await s.runs();
    await s.settleRun(found3!);
    assert.equal(tool.open_.length, 1);
  });

  it("批量分诊在派活前持久化，重启和重试复用一个工作树", async () => {
    const mark = { issue: 5, title: "甲", triggerAt: 100, head: "h", timeout: 10, others: [{ issue: 8, title: "乙", triggerAt: 200 }] };
    const s = sessions();
    await s.refresh();
    await s.prepareTriage(mark, "auto/triage-5");
    const resumed = sessions();
    assert.deepEqual((await resumed.triages())[0]!.mark, mark);
    for (const n of [0, 1]) {
      await resumed.startTriage(mark, "auto/triage-5", { key: `triage:5/100/main/${n}`, agent: AGENT, title: "分诊", text: "查" });
    }
    assert.equal(tool.open_.length, 1);
    assert.equal((await sessions().triages())[0]?.sessions.length, 2);
  });

  it("worktree 创建后脚本在新建 worktree 中执行一次，且失败或超时均不影响主流程", async () => {
    const scriptLogs: string[] = [];
    const markerFile = join(root, "hook-runs.log");
    const okScript = `node -e 'const fs=require("fs"); fs.appendFileSync(${JSON.stringify(markerFile)}, JSON.stringify({cwd:process.cwd(),wt:process.env.FOREMAN_WORKTREE_DIR,repo:process.env.FOREMAN_REPO_DIR,branch:process.env.FOREMAN_BRANCH,project:process.env.FOREMAN_REPO,ref:process.env.FOREMAN_REF})+"\\n")'`;
    const s = new LocalSessions(tool, new Records(dataDir(), (m) => scriptLogs.push(m)), {
      repo: "o/r",
      trunk: "main",
      dir: repo,
      postCreateScript: okScript,
      log: (m) => scriptLogs.push(m),
    });
    await s.refresh();
    // 1. 开发单新建 worktree 时执行一次，复用已有 worktree 不重复执行
    await s.prepareBase(snapshot());
    await s.start(snapshot(), dev());
    // 2. 定时任务新建 worktree 时也执行
    await s.startRun({ job: "qa", name: "每日 QA", issue: 5, slot: 1000, head: "h", timeout: 1 }, "auto/qa-hook", { agent: AGENT, title: "QA", text: "查" });
    // 3. Bug 分诊新建 worktree 时也执行
    await s.startTriage({ issue: 9, title: "报错", triggerAt: 2000, head: "h", timeout: 1 }, "auto/triage-9", { key: "triage:9/2000/0", agent: AGENT, title: "分诊", text: "查" });

    const lines = readFileSync(markerFile, "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, string>);
    assert.equal(lines.length, 3);
    assert.equal(lines[0]!["branch"], "auto/issue-1");
    assert.equal(lines[0]!["ref"], "issue:1");
    assert.equal(lines[0]!["project"], "o/r");
    assert.equal(lines[0]!["repo"], repo);
    assert.ok(lines[0]!["cwd"]!.endsWith(tool.open_[0]!.dir) || lines[0]!["wt"] === tool.open_[0]!.dir);
    assert.equal(lines[1]!["branch"], "auto/qa-hook");
    assert.equal(lines[2]!["branch"], "auto/triage-9");

    // 4. 脚本返回非 0 退出码：不抛错，不影响后续启动会话，且记录日志
    const failLogs: string[] = [];
    const sFail = new LocalSessions(tool, new Records(dataDir(), (m) => failLogs.push(m)), {
      repo: "o/r",
      trunk: "main",
      dir: repo,
      postCreateScript: `node -e 'console.error("setup boom"); process.exit(2)'`,
      log: (m) => failLogs.push(m),
    });
    await sFail.prepareBase(snapshot(2));
    await sFail.start(snapshot(2), dev("issue:2/1/dev/0/0"));
    assert.ok(failLogs.some((m) => m.includes("执行失败（不影响主流程") && m.includes("setup boom")));

    // 5. 脚本超时：自动终止且不阻塞主流程
    const timeoutLogs: string[] = [];
    const sTimeout = new LocalSessions(tool, new Records(dataDir(), (m) => timeoutLogs.push(m)), {
      repo: "o/r",
      trunk: "main",
      dir: repo,
      postCreateScript: `node -e 'setTimeout(() => {}, 10000)'`,
      postCreateTimeoutMs: 250,
      log: (m) => timeoutLogs.push(m),
    });
    await sTimeout.prepareBase(snapshot(3));
    await sTimeout.start(snapshot(3), dev("issue:3/1/dev/0/0"));
    assert.ok(timeoutLogs.some((m) => m.includes("超时")));
  });

  it("formatPickedScript 正确生成项目内/外脚本与跨平台执行命令", () => {
    assert.equal(formatPickedScript("/code/web/scripts/setup.sh", "/code/web", { platform: "darwin", executable: true }), '"$FOREMAN_REPO_DIR/scripts/setup.sh"');
    assert.equal(formatPickedScript("/code/web/scripts/setup.sh", "/code/web", { platform: "darwin", executable: false }), 'sh "$FOREMAN_REPO_DIR/scripts/setup.sh"');
    assert.equal(formatPickedScript("/code/web/scripts/init.mjs", "/code/web", { platform: "darwin", executable: false }), 'node "$FOREMAN_REPO_DIR/scripts/init.mjs"');
    assert.equal(formatPickedScript("/code/web/my scripts/a$b.py", "/code/web", { platform: "darwin", executable: false }), 'python3 "$FOREMAN_REPO_DIR/my scripts/a\\$b.py"');
    assert.equal(formatPickedScript("/Users/me/shared/init.sh", "/code/web", { platform: "darwin", executable: false }), 'sh "/Users/me/shared/init.sh"');
    assert.equal(formatPickedScript("C:\\code\\web\\scripts\\setup.ps1", "C:\\code\\web", { platform: "win32" }), 'powershell -ExecutionPolicy Bypass -File "%FOREMAN_REPO_DIR%\\scripts\\setup.ps1"');
    assert.equal(formatPickedScript("C:\\code\\web\\scripts\\setup.bat", "C:\\code\\web", { platform: "win32" }), '"%FOREMAN_REPO_DIR%\\scripts\\setup.bat"');
  });
});
