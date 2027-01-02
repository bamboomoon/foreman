import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { createSettingsIssue, inspect } from "../server/admin.ts";
import type { Forge } from "../server/forge/forge.ts";
import { repoIn } from "../server/git.ts";
import { reviewPrompt, type PromptContext } from "../server/prompts.ts";
import { developersOf, flowSettings, Loader } from "../server/setup.ts";
import { parseTeam, renderTeam, TeamStore } from "../server/team.ts";
import { BLANK_TEMPLATE, JOB_TEMPLATES, unknownJobPlaceholders } from "../shared/jobs.ts";
import { DEFAULT_PROMPTS, DEFAULT_TRIAGE_PROMPT, FIXED, FIXED_TRIAGE, fill, unknownPlaceholders, unknownTriagePlaceholders } from "../shared/prompts.ts";
import { machineSchema, teamSchema, type Team } from "../shared/settings.ts";

const team = (over: Record<string, unknown> = {}): Team => teamSchema.parse(over);
const dataDir = () => mkdtempSync(join(tmpdir(), "foreman-"));
const values = { task: "做事", repo: "o/r", issue: "7", pr: "", branch: "b", target: "main", trunk: "main", head: "" };

/** 只有设置 Issue 的平台 */
function forge(bodies: Record<number, string>, over: Partial<Forge> = {}): Forge {
  return {
    issueBody: async (n: number) => bodies[n] ?? Promise.reject(new Error("读不到")),
    setIssueBody: async (n: number, body: string) => void (bodies[n] = body),
    createIssue: async (_title: string, body: string) => ((bodies[9] = body), 9),
    inspect: async (trunk?: string) => ({ trunk: trunk ?? "main", problems: [] }),
    prepare: async () => {},
    ...over,
  } as Forge;
}

describe("本机设置", () => {
  const project = { repo: "o/r", dir: "/x" };
  const ok = (machine: unknown) => machineSchema.safeParse(machine).success;
  it("默认合计 2 张单，新项目是停用的，默认运行中", () => {
    const machine = machineSchema.parse({ projects: [project] });
    assert.equal(machine.total, 2);
    assert.equal(machine.pause, "off");
    assert.equal(machine.projects[0]!.mode, "off");
  });
  it("本机暂停模式支持 off/drain/all，并兼容旧配置 paused 布尔字段", () => {
    assert.equal(machineSchema.parse({ pause: "drain" }).pause, "drain");
    assert.equal(machineSchema.parse({ pause: "all" }).pause, "all");
    const migratedTrue = machineSchema.parse({ paused: true });
    assert.equal(migratedTrue.pause, "all");
    assert.deepEqual(machineSchema.parse(migratedTrue), migratedTrue);
    const migratedFalse = machineSchema.parse({ paused: false });
    assert.equal(migratedFalse.pause, "off");
    assert.deepEqual(machineSchema.parse(migratedFalse), migratedFalse);
    assert.equal(machineSchema.parse({ pause: "drain", paused: true }).pause, "drain");
    assert.equal(ok({ pause: "invalid" }), false);
  });
  it("合计上限和项目上限至少填一个", () => {
    assert.equal(ok({ total: null, projects: [project] }), false);
    assert.equal(ok({ total: null, projects: [{ ...project, limit: 1 }] }), true);
  });
  it("没有设置 Issue 可以试跑，不能启用；仓库不能重复", () => {
    assert.equal(ok({ projects: [{ ...project, mode: "dry" }] }), true);
    assert.equal(ok({ projects: [{ ...project, mode: "on" }] }), false);
    assert.equal(ok({ projects: [{ ...project, mode: "on", issue: 1 }] }), true);
    assert.equal(ok({ projects: [project, { repo: "O/R", dir: "/y" }] }), false);
  });
});

describe("提示词", () => {
  it("填占位符；没写任务也会带上；填进去的内容不再替换", () => {
    assert.equal(fill("/x {{task}} #{{ issue }}", values), "/x 做事 #7");
    assert.equal(fill("只写测试", values), "做事\n\n只写测试");
    assert.equal(fill("{{task}}", { ...values, task: "看 {{branch}}" }), "看 {{branch}}");
  });
  it("默认提示词里的占位符都认识，写错的不能保存", () => {
    for (const text of Object.values(DEFAULT_PROMPTS)) assert.deepEqual(unknownPlaceholders(text), []);
    assert.deepEqual(unknownTriagePlaceholders(DEFAULT_TRIAGE_PROMPT), []);
    for (const job of JOB_TEMPLATES) assert.deepEqual(unknownJobPlaceholders(job.prompt), []);
    const saved = teamSchema.safeParse({ ...team(), rework: { prompt: "{{isue}}" } });
    assert.match(saved.error!.issues[0]!.message, /isue/);
  });
  it("审核系统固定段不写具体修法，默认模板约束只报事实并按首轮/再审输出", () => {
    assert.ok(!FIXED.review.includes("最小改法"));
    assert.match(FIXED.review, /不要加一级或二级标题/);
    assert.match(FIXED.rework, /## 运行要求[\s\S]*Foreman 运行记录[\s\S]*## 交付/);
    assert.ok(!FIXED_TRIAGE.includes("不超过 20 行"));
    assert.match(DEFAULT_PROMPTS.review, /不写修复方向/);
    assert.match(DEFAULT_PROMPTS.review, /仓库相对路径/);
    const verifyJob = JOB_TEMPLATES.find((j) => j.id === "verify-skill")!;
    assert.ok(!verifyJob.prompt.includes("核对 {{repo}} 的验证技能"));
    for (const text of [...Object.values(DEFAULT_PROMPTS), DEFAULT_TRIAGE_PROMPT, ...JOB_TEMPLATES.map((j) => j.prompt), BLANK_TEMPLATE.prompt]) {
      assert.ok(!text.includes("/poteto-mode"));
    }
    const ctx = {
      repo: "o/r",
      words: { platform: "GitHub", cli: "gh", pr: "PR" },
      trunk: "main",
      resuming: false,
      snapshot: {
        branch: "auto/issue-1",
        upstream: [],
        task: { ref: "issue:1", issue: { number: 1 }, pr: { number: 2, head: "abc", stacked: false, verdicts: [] } },
      },
    } as unknown as PromptContext;
    const first = reviewPrompt(ctx, { head: "abc", recheck: false, stacked: false, priorReview: false });
    assert.ok(!first.includes("再审说明"));
    assert.ok(!first.includes("复审说明"));
    const second = reviewPrompt(ctx, { head: "def", recheck: false, stacked: false, priorReview: true });
    assert.match(second, /再审说明/);
    const recheck = reviewPrompt(ctx, { head: "abc", recheck: true, stacked: false, priorReview: true });
    assert.match(recheck, /复审说明/);
    assert.doesNotMatch(recheck, /git diff/);
    assert.match(reviewPrompt(ctx, { head: "abc", recheck: false, stacked: false, unavailable: true }), /历史已改写.*git diff origin\/main/);
    const recheckMeta = reviewPrompt(ctx, { head: "abc", recheck: "updated", stacked: false, priorReview: true });
    assert.match(recheckMeta, /处理会话已回复完成/);
  });
});

describe("团队设置", () => {
  it("项目暂停模式支持 off/drain/all，兼容旧配置 paused 布尔字段，且读写往返幂等", () => {
    assert.equal(teamSchema.parse({}).pause, "off");
    assert.equal(teamSchema.parse({ pause: "drain" }).pause, "drain");
    assert.equal(teamSchema.parse({ pause: "all" }).pause, "all");
    const migratedTrue = teamSchema.parse({ paused: true });
    assert.equal(migratedTrue.pause, "all");
    assert.deepEqual(teamSchema.parse(migratedTrue), migratedTrue);
    const migratedFalse = teamSchema.parse({ paused: false });
    assert.equal(migratedFalse.pause, "off");
    assert.deepEqual(teamSchema.parse(migratedFalse), migratedFalse);
    assert.equal(teamSchema.parse({ pause: "drain", paused: true }).pause, "drain");
    assert.equal(teamSchema.safeParse({ pause: "invalid" }).success, false);
    for (const pause of ["off", "drain", "all"] as const) {
      const saved = team({ pause });
      const state = parseTeam(renderTeam(saved));
      assert.deepEqual(state.status === "ready" && state.values, saved);
    }
  });
  it("审核开关默认开启，兼容旧配置空审核者列表，关闭后保留配置且读写幂等", () => {
    assert.equal(teamSchema.parse({}).reviewEnabled, true);
    const legacyOff = teamSchema.parse({ reviewers: [] });
    assert.equal(legacyOff.reviewEnabled, false);
    assert.deepEqual(teamSchema.parse(legacyOff), legacyOff);
    assert.equal(teamSchema.parse({ reviewEnabled: true, reviewers: [] }).reviewEnabled, true);
    const closed = team({
      reviewEnabled: false,
      reviewInParallel: false,
      reviewers: [{ id: "carbon", model: "a/b", fallback: { model: "c/d", prompt: "备用 {{task}}" }, prompt: "审核 {{task}}", timeoutMinutes: 45 }],
    });
    const state = parseTeam(renderTeam(closed));
    assert.deepEqual(state.status === "ready" && state.values, closed);
  });
  it("写进 Issue 再读出来不变，提示词里有代码块也一样", () => {
    const prompt = "先跑：\n```json\n{}\n```\n再看 <!-- 注释 -->";
    const saved = team({
      trunk: "bot/main",
      dev: { model: "a/b", prompt },
      reviewers: [{ id: "carbon", model: "a/b", fallback: { model: "c/d", thinking: "high", prompt: "备用审核 {{task}}" }, timeoutMinutes: 60 }],
    });
    const state = parseTeam(renderTeam(saved));
    assert.deepEqual(state.status === "ready" && state.values, saved);
    // 网页上编辑过的正文换行是 CRLF
    assert.equal(parseTeam(renderTeam(saved).replaceAll("\n", "\r\n")).revision, state.revision);
  });
  it("别人改过就不覆盖", async () => {
    const bodies: Record<number, string> = { 1: renderTeam(team()) };
    const [mine, theirs] = [new TeamStore(dataDir()), new TeamStore(dataDir())];
    const f = forge(bodies);
    const { revision } = await mine.read("o/r", 1, f);
    const saved = await theirs.save("o/r", 1, f, revision, team({ pause: "all" }));
    assert.equal(saved.status, "saved");
    assert.deepEqual(await mine.save("o/r", 1, f, revision, team({ trunk: "x" })), { status: "conflict" });
    assert.match(bodies[1]!, /"pause": "all"/);
  });
  it("旧设置自动兼容，切换和编辑后其他机器仍能找回原开发者，来回切换不重复存储", async () => {
    const initial = team({ dev: { model: "a/one", thinking: "high", mode: "ask", prompt: "原配置", timeoutMinutes: 17 } });
    assert.deepEqual(initial.inactiveDevs, []);
    assert.equal(initial.reviewScope, "incremental");
    const f = forge({ 1: renderTeam(initial) });
    const store = new TeamStore(dataDir());
    const edited = { ...initial.dev, prompt: "更新后的配置" };
    for (const dev of [edited, initial.dev, edited]) {
      const { revision } = await store.read("o/r", 1, f);
      await store.save("o/r", 1, f, revision, { ...initial, dev });
    }
    const remote = await new TeamStore(dataDir()).read("o/r", 1, f);
    assert.equal(remote.status, "ready");
    assert.equal(remote.values.devHistory.length, 2);
    const current = developersOf(remote.values);
    assert.deepEqual(current.versions.get(developersOf(initial).active), current.legacy);
    assert.equal(current.legacy.timeout, 17 * 60000);
    assert.equal(current.legacy.prompt, "原配置");
    assert.equal(current.versions.get(current.active)?.prompt, "更新后的配置");
  });
  it("新建设置 Issue 沿用本机的设置", async () => {
    const teams = new TeamStore(dataDir());
    teams.init("o/r", "bot/main");
    teams.init("o/r", "main");
    const bodies: Record<number, string> = {};
    assert.equal(await createSettingsIssue(teams, forge(bodies), "o/r"), 9);
    const state = parseTeam(bodies[9]!);
    assert.equal(state.status === "ready" && state.values.trunk, "bot/main");
  });
});

describe("每轮读设置", () => {
  const repoDir = dataDir();
  const setup = (f: Forge, log: string[] = []) => new Loader({ machineId: "m", hostname: "主机", teams: new TeamStore(dataDir()), log: (m) => log.push(m), forge: () => f, sessions: () => ({}) as never });
  const machine = (mode: string, issue?: number, dir = repoDir) => machineSchema.parse({ projects: [{ repo: "o/r", dir, mode, ...(issue && { issue }) }] });

  it("设置 Issue 改坏时沿用上次有效的，并提醒一次；改好后恢复", async () => {
    const bodies: Record<number, string> = { 1: renderTeam(team({ trunk: "a", pause: "all" })) };
    const log: string[] = [];
    const loader = setup(forge(bodies), log);
    await loader.load(machine("on", 1));
    bodies[1] = bodies[1]!.replace('"trunk": "a"', '"trunk": ""');
    for (let i = 0; i < 2; i++) {
      const { projects, incomplete } = await loader.load(machine("on", 1));
      assert.deepEqual([projects[0]!.trunk, projects[0]!.pause, incomplete], ["a", "all", false]);
    }
    assert.equal(log.length, 1);
    assert.match(loader.problems.get("o/r")!, /沿用上次有效的：trunk：要填基准分支/);
    bodies[1] = renderTeam(team({ trunk: "b", pause: "drain" }));
    const loaded = await loader.load(machine("on", 1));
    assert.deepEqual([loaded.projects[0]!.trunk, loaded.projects[0]!.pause], ["b", "drain"]);
    assert.equal(loader.problems.size, 0);
  });
  it("本地目录不存在时标出问题并停止加载，换回有效目录后恢复", async () => {
    const bodies: Record<number, string> = { 1: renderTeam(team()) };
    const log: string[] = [];
    const loader = setup(forge(bodies), log);
    const missing = join(repoDir, "moved-away");
    const first = await loader.load(machine("on", 1, missing));
    assert.deepEqual([first.projects.length, first.incomplete], [0, true]);
    assert.match(loader.problems.get("o/r")!, /本机没有这个目录/);
    await loader.load(machine("on", 1, missing));
    assert.equal(log.length, 1);

    const recovered = await loader.load(machine("on", 1, repoDir));
    assert.deepEqual([recovered.projects.length, recovered.incomplete], [1, false]);
    assert.equal(loader.problems.size, 0);
  });
  it("从没读到过有效设置的项目不处理，也不能当作没有单", async () => {
    const { projects, incomplete } = await setup(forge({})).load(machine("on", 1));
    assert.deepEqual([projects.length, incomplete], [0, true]);
  });
  it("试跑不建标签，停用的不读", async () => {
    const f = forge({}, { prepare: async () => assert.fail("试跑时不该写") });
    const { projects } = await setup(f).load(machine("dry"));
    assert.equal(projects[0]!.dryRun, true);
    assert.deepEqual((await setup(f).load(machine("off"))).projects, []);
  });
  it("设置没变时一直用同一个会话接入", async () => {
    const f = forge({ 1: renderTeam(team()) });
    const loader = new Loader({ machineId: "m", hostname: "", teams: new TeamStore(dataDir()), log: () => {}, forge: () => f, sessions: () => ({}) as never });
    const [a, b] = [await loader.load(machine("on", 1)), await loader.load(machine("on", 1))];
    assert.equal(a.projects[0]!.sessions, b.projects[0]!.sessions);
  });
  it("分步的超时和提示词传到流程里", async () => {
    const values = team({ dev: { model: "a/b", timeoutMinutes: 10 }, rework: { timeoutMinutes: 20, prompt: "改" }, reviewers: [{ id: "r", model: "c/d", timeoutMinutes: 30, prompt: "审" }] });
    const { projects: [p] } = await setup(forge({ 1: renderTeam(values) })).load(machine("on", 1));
    assert.deepEqual(p!.settings.timeouts, { dev: 600_000, rework: 1_200_000, reviewers: { r: 1_800_000 } });
    assert.deepEqual(p!.prompts, { rework: "改", reviewers: { r: "审" } });
    assert.deepEqual(p!.settings.reviewers, [{ id: "r", model: "c/d", account: "c" }]);
  });
  it("只让未暂停的审核者按原顺序参与审核，全部暂停等同关闭自动审核", () => {
    const values = team({
      reviewInParallel: false,
      reviewers: [
        { id: "a", model: "a/1", paused: true, fallback: { model: "b/2", prompt: "备" }, prompt: "审" },
        { id: "b", model: "b/1" },
        { id: "c", model: "c/1", paused: false },
      ],
    });
    const state = parseTeam(renderTeam(values));
    assert.equal(state.status, "ready");
    assert.deepEqual(state.values, values);
    const flow = flowSettings(state.values);
    assert.deepEqual(flow.reviewers.map((r) => r.id), ["b", "c"]);
    assert.equal(flow.reviewInParallel, false);
    const allPaused = team({ ...values, reviewers: values.reviewers.map((r) => ({ ...r, paused: true })) });
    assert.equal(allPaused.reviewEnabled, true);
    assert.deepEqual(flowSettings(allPaused), flowSettings({ ...values, reviewEnabled: false }));
  });
  it("关闭自动审核时流程跳过审核，但保留审核者配置与超时", async () => {
    const values = team({
      dev: { model: "a/b", timeoutMinutes: 10 },
      reviewEnabled: false,
      reviewers: [{ id: "r", model: "c/d", fallback: { model: "e/f", prompt: "备" }, timeoutMinutes: 30, prompt: "审" }],
    });
    const { projects: [p] } = await setup(forge({ 1: renderTeam(values) })).load(machine("on", 1));
    assert.deepEqual(p!.settings.reviewers, []);
    assert.deepEqual(p!.settings.timeouts.reviewers, { r: 1_800_000 });
    assert.deepEqual(p!.prompts.reviewers, { r: "审" });
    assert.deepEqual(p!.prompts.reviewerFallbacks, { r: "备" });
  });
});

describe("添加项目", () => {
  it("从 origin 地址认出仓库", () => {
    for (const url of ["git@github.com:o/r.git", "https://github.com/o/r", "https://github.com/o/r.git/", "ssh://git@github.com:22/o/r.git", "git@work-alias:o/r.git"]) assert.equal(repoIn(url), "o/r", url);
  });
  it("目录不对时说清楚", async () => {
    const { problems } = await inspect(() => forge({}), { dir: "/没有这个目录" });
    assert.match(problems[0]!, /本机没有这个目录/);
    assert.match((await inspect(() => forge({}), { dir: dataDir() })).problems[0]!, /不是 git 仓库/);
  });
});
