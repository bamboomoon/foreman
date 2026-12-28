/**
 * 用真实的编程工具和临时仓库跑一遍完整流程。会花一点额度，所以不进 npm test；改了适配器或升级了工具后手动跑。
 * node test/live.ts alma=http://127.0.0.1:23001 claude-code-acp/haiku low
 * 临时目录和工具里的会话不自动删，跑完看一眼再清理。
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Snapshot } from "../server/forge/forge.ts";
import type { Agent } from "../server/model.ts";
import { Records } from "../server/records.ts";
import { LocalSessions } from "../server/sessions/local.ts";
import type { Observed } from "../server/sessions/sessions.ts";
import { connect } from "../server/tools/connect.ts";

const [address, model, thinking] = process.argv.slice(2);
if (!address || !model) throw new Error("用法：node test/live.ts <paseo、alma 或 alma-herdr>=<地址> <提供方/模型> [思考档位]");

const root = mkdtempSync(join(tmpdir(), "foreman-live-"));
const git = (dir: string, ...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const clone = (name: string) => {
  git(root, "clone", "--quiet", "origin.git", name);
  const dir = join(root, name);
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@example.invalid");
  git(dir, "checkout", "--quiet", "-B", "main");
  return dir;
};
const commit = (dir: string, file: string) => {
  writeFileSync(join(dir, file), file);
  git(dir, "add", "-A");
  git(dir, "commit", "--quiet", "-m", file);
  git(dir, "push", "--quiet", "origin", "main");
};
git(root, "init", "--quiet", "--bare", "-b", "main", "origin.git");
const repo = clone("foreman-live");
commit(repo, "a.txt");
// 主目录落后于远端，工作树仍要从远端最新的提交开始
const other = clone("other");
git(other, "pull", "--quiet", "origin", "main");
commit(other, "b.txt");

const { tool, close } = await connect(address, root);
const sessionsAt = (data: string) => new LocalSessions(tool, new Records(join(root, data), console.log), { repo: "foreman/live", trunk: "main", dir: repo });
const snapshot = {
  task: { ref: "issue:1", project: "foreman/live", claims: [{ id: 1, machine: "m", round: 1, since: 0, fresh: true }], journal: [], notes: {} },
  title: "接口测试", url: "", branch: "auto/issue-1", upstream: [],
} as unknown as Snapshot;
const agent: Agent = { model, account: "live", ...(thinking && { thinking }) };

const began = Date.now();
let failed = 0;
const check = (name: string, ok: boolean, seen?: unknown) => {
  if (!ok) failed++;
  console.log(`${Math.round((Date.now() - began) / 1000)} 秒 ${ok ? "✔" : "✘"} ${name}${ok || seen === undefined ? "" : ` ${JSON.stringify(seen)}`}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const refused = (work: Promise<unknown>) => work.then(() => false, () => true);
const s = sessionsAt("data");
const until = async (done: (o: Observed) => boolean): Promise<Observed> => {
  const deadline = Date.now() + 120_000;
  for (;;) {
    const seen = await s.read(snapshot);
    if (done(seen) || Date.now() > deadline) return seen;
    await sleep(700);
  }
};
const ended = (count: number) => (o: Observed) => o.local.sessions.length === count && o.local.sessions.every((x) => x.state === "ended");

await s.refresh();
await s.prepareBase(snapshot);
let seen = await s.read(snapshot);
const place = (await tool.places()).find((p) => p.id === seen.view!.workspaceId)!;
check("工作树从远端最新的提交开始", existsSync(join(place.dir, "b.txt")) && seen.local.workspace?.base === "ready", seen);
check("模型写错时拒绝", await refused(tool.start(place.id, { id: "bad", agent: { ...agent, model: `${model}-没有` }, title: "不该出现", text: "x" })));

const dev = {
  key: "issue:1/1/dev/0/0", role: "writer" as const, agent, title: "开发",
  text: '在当前目录新建 c.txt，内容为 3，git add、commit（消息 c），然后 git push origin auto/issue-1。最后一行只输出 {"result":"finished"}',
};
await s.start(snapshot, dev);
seen = await s.read(snapshot);
const writer = seen.local.sessions[0]!.id;
check("启动后就是运行中", seen.local.sessions[0]!.state === "running", seen.local);
check("重复启动返回原来的", (await tool.start(place.id, { id: `foreman:foreman/live:${dev.key}`, agent, title: "重复", text: "重复" })) === writer && (await tool.sessions(place.id)).length === 1);
seen = await until(ended(1));
check("开发完成并已推送", seen.local.sessions[0]!.turns[0]?.outcome?.kind === "finished" && seen.local.workspace?.clean === true, seen.local);
check("会话标题没被改", seen.view!.sessions[writer]?.title === "开发", seen.view);

const mark = (name: string) => join(place.dir, name);
const command = `用后台方式运行 \`touch started.txt && sleep 40 && touch leaked.txt\`，再在前台运行 \`sleep 40\`。`;
await s.send(snapshot, writer, "issue:1/1/rework/1/0", command);
await s.send(snapshot, writer, "issue:1/1/rework/1/0", command);
check("重复派活只有一条", (await tool.entries(writer)).filter((e) => e.type === "message").length === 2);
for (let i = 0; i < 60 && !existsSync(mark("started.txt")); i++) await sleep(500);
check("后台命令跑起来了", existsSync(mark("started.txt")));
const startedAt = Date.now();
await sleep(3_000);
await s.stop(writer);
seen = await s.read(snapshot);
check("停下后算中断", ended(1)(seen) && seen.local.sessions[0]!.turns[1]?.outcome?.kind === "crashed", seen.local);
rmSync(mark("started.txt"), { force: true });

await s.send(snapshot, writer, "issue:1/1/rework/1/1", '不要用工具，最后一行只输出 {"result":"question"}');
seen = await until(ended(1));
check("停下后能续接", seen.local.sessions[0]!.turns[2]?.outcome?.kind === "question", seen.local);

const head = git(place.dir, "rev-parse", "HEAD");
const review = (reviewer: string) => s.start(snapshot, {
  key: `issue:1/1/review/0/${head}/first/${reviewer}/0`, role: "review", reviewer, head, agent, title: `审核 · ${reviewer}`,
  text: `运行 sleep 5，然后最后一行只输出 {"pass":true,"head":"${head}"}`,
});
await review("r1");
await review("r2");
seen = await s.read(snapshot);
check("两个审核同时进行", seen.local.sessions.filter((x) => x.role === "review" && x.state === "running").length === 2, seen.local);
seen = await until(ended(3));
const verdicts = seen.local.sessions.filter((x) => x.role === "review").map((x) => x.turns[0]?.outcome);
check("两个审核结论都读得出", verdicts.length === 2 && verdicts.every((v) => v?.kind === "verdict" && v.pass && v.head === head), seen.local);

const fresh = sessionsAt("data-lost");
await fresh.refresh();
const found = (await fresh.read(snapshot)).local.sessions;
check("本机记录丢了能认回来", found.length === 3 && found.filter((x) => x.role === "review").length === 2, found);

await sleep(Math.max(0, startedAt + 43_000 - Date.now()));
check("后台命令真的停了", !existsSync(mark("leaked.txt")));
writeFileSync(mark("dirty.txt"), "x");
check("有未提交内容时拒绝归档", (await refused(s.archive(snapshot))) && existsSync(mark("dirty.txt")));
rmSync(mark("dirty.txt"));
await s.archive(snapshot);
check("归档后工作树没了、分支还在", !existsSync(place.dir) && git(repo, "rev-parse", "auto/issue-1") === head);
check("归档后会话记录还在", (await tool.entries(writer)).length > 3);

await close();
console.log(`${failed ? `${failed} 项没通过` : "全部通过"}。临时目录：${root}`);
process.exitCode = failed ? 1 : 0;
