/** 架构文档里的规则，逐条对照 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { decide, stageOf, type Context } from "../server/flow.ts";
import {
  QUOTA_RESUME_BUFFER,
  type ReworkCause,
  type Action, type Claim, type Dependency, type Issue, type JournalEntry, type Limits, type Local, type Outcome, type PullRequest, type Session, type Task,
} from "../server/model.ts";
import { claimOffer, currentClaim, dependencyState } from "../server/ownership.ts";
import { plan } from "../server/scheduler.ts";
import { MINUTE, settings } from "./world.ts";

const NOW = 1_000 * MINUTE;
const agent = { model: "m", account: "main" };

const claim = (over: Partial<Claim> = {}): Claim => ({ id: 1, machine: "me", round: 1, since: 10, fresh: true, ...over });
const issue = (over: Partial<Issue> = {}): Issue => ({
  open: true, labels: { "auto:in-progress": 11 }, dependencies: [], hasOpenChildren: false, ...over,
});
const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 9, state: "open", draft: false, head: "h1", headAt: NOW, stacked: false, labels: { "auto:pr": 12, "auto:reviewing": 13 },
  ci: "passed", mergeable: "clean", verdicts: [], feedback: [], ...over,
});
const dep = (over: Partial<Dependency> = {}): Dependency => ({
  number: 1, open: true, notPlanned: false, doneLabel: false, claimed: true, pr: "none", ...over,
});
const events = (...entries: JournalEntry[]) => entries.map((e) => ({ ...e, round: 1 }));
const task = (over: Partial<Task> = {}): Task => ({
  ref: "issue:1", project: "p", issue: issue(), claims: [claim()], journal: [], notes: {}, ...over,
});
/** 已有 PR、正在检查的单 */
const checking = (prOver: Partial<PullRequest> = {}, ...entries: JournalEntry[]) =>
  task({ pr: pr(prOver), journal: events({ type: "adopted" }, ...entries) });
const READY = { "auto:pr": 12, "auto:ready": 20 } as const;
const done = (prOver: Partial<PullRequest> = {}, issueOver: Partial<Issue> = {}) =>
  task({
    issue: issue({ labels: { "auto:done": 21 }, ...issueOver }), pr: pr({ labels: READY, ...prOver }),
    journal: events({ type: "adopted" }, { type: "done", head: "h1" }, { type: "handed-over" }),
  });

const session = (over: Partial<Session> = {}): Session => ({
  id: "s1", role: "writer", state: "ended", startedAt: NOW - 90 * MINUTE, lastActivityAt: NOW - 40 * MINUTE, turns: [], ...over,
});
const worked = (key: string, outcome?: Outcome, over: Partial<Session> = {}) =>
  session({ turns: [{ key: `issue:1/1/${key}`, ...(outcome && { outcome }) }], ...over });
const reviewed = (reviewer: string, outcome: Outcome, over: Partial<Session> = {}) =>
  worked(`review/0/h1/first/${reviewer}/0`, outcome, { id: `r${reviewer}`, role: "review", reviewer, head: "h1", ...over });
const local = (sessions: Session[] = [], workspace: Local["workspace"] = { clean: true, base: "ready" }): Local => ({ sessions, workspace });

const run = (t: Task, l: Local = local(), over: Partial<Context> = {}) =>
  decide(t, l, { machine: "me", now: NOW, settings: settings(), granted: false, paused: false, quota: {}, ...over });
const appended = (actions: Action[]) => actions.flatMap((a) => (a.type === "append" ? [a.entry] : []));
const stopReason = (actions: Action[]) => appended(actions).flatMap((e) => (e.type === "stop" ? [e.reason] : []))[0];
const started = (actions: Action[]) => actions.flatMap((a) => (a.type === "start" || a.type === "send" ? [a.prompt] : []));
const verdict = (reviewer: string, pass: boolean, recheck?: number | string) => ({
  reviewer, head: "h1", pass, ...(recheck !== undefined && { recheck }),
});
const FAILED_A = [verdict("a", false), verdict("b", true)];
const reworks = (n: number, cause: ReworkCause = "review") =>
  Array.from({ length: n }, (_, i): JournalEntry[] => [
    { type: "rework", cause, head: `old${i}`, feedback: [] },
    { type: "rework-end", result: "pushed" },
  ]).flat();

describe("认领", () => {
  const queued = (over: Partial<Issue> = {}) => task({ claims: [], issue: issue({ labels: { "auto:queued": 10 }, ...over }) });

  test("只认打了标签的单", () => {
    assert.ok(claimOffer(queued(), "me"));
    assert.equal(claimOffer(queued({ labels: {} }), "me"), undefined);
    assert.equal(claimOffer(queued({ labels: { "auto:qa": 10 } }), "me"), undefined);
    assert.equal(claimOffer(queued({ open: false }), "me"), undefined);
  });

  test("没有 Issue 的 PR 看 auto:pr", () => {
    const own = (labels: PullRequest["labels"]): Task => ({ ref: "pr:9", project: "p", pr: pr({ labels }), claims: [], journal: [], notes: {} });
    assert.ok(claimOffer(own({ "auto:pr": 10 }), "me"));
    assert.equal(claimOffer(own({}), "me"), undefined);
    assert.equal(claimOffer(own({ "auto:resume": 10 }), "me"), undefined);
  });

  test("同一轮编号最小的获胜，之后的轮次优先", () => {
    const rivals = [claim({ id: 7, machine: "b" }), claim({ id: 5, machine: "a" })];
    assert.equal(currentClaim(task({ claims: rivals }))?.machine, "a");
    assert.equal(currentClaim(task({ claims: [...rivals, claim({ id: 9, machine: "c", round: 2 })] }))?.machine, "c");
  });

  test("转交：别的机器可以接，原机器不参加", () => {
    const t = task({ issue: issue({ labels: { "auto:failed": 11, "auto:release": 20 } }) });
    assert.equal(claimOffer(t, "me"), undefined);
    assert.deepEqual(claimOffer(t, "other"), { round: 2, fresh: false, since: 20 });
  });

  test("用过的转交标签不会引发第二次转交", () => {
    const t = task({ claims: [claim(), claim({ id: 2, machine: "b", round: 2, since: 20, fresh: false })], issue: issue({ labels: { "auto:release": 20 } }) });
    assert.equal(claimOffer(t, "c"), undefined);
  });

  test("关闭后只有重新打的标签才算重做", () => {
    const closed = { lastClosedAt: 30 };
    assert.equal(claimOffer(task({ issue: issue({ ...closed, labels: { "auto:queued": 10 } }) }), "b"), undefined);
    assert.deepEqual(claimOffer(task({ issue: issue({ ...closed, labels: { "auto:queued": 40 } }) }), "b"), { round: 2, fresh: true, since: 40 });
  });

  test("读到标签之后 Issue 才被关掉，认领了也不做", () => {
    assert.equal(stageOf(task({ issue: issue({ open: false, lastClosedAt: 15 }) })), "ended");
  });

  test("重做不沿用上一轮的进度", () => {
    const t = task({ claims: [claim(), claim({ id: 2, round: 2, since: 40 })], journal: events({ type: "adopted" }, { type: "stop", reason: "no_result" }) });
    assert.equal(stageOf(t), "developing");
  });
});

describe("依赖", () => {
  test("前置的状态", () => {
    assert.equal(dependencyState(dep()), "pending");
    assert.equal(dependencyState(dep({ doneLabel: true, pr: "open" })), "ready");
    assert.equal(dependencyState(dep({ open: false, pr: "merged" })), "landed");
    assert.equal(dependencyState(dep({ open: false, claimed: false })), "landed");
    assert.equal(dependencyState(dep({ open: false, claimed: true })), "void");
    assert.equal(dependencyState(dep({ doneLabel: true, pr: "closed" })), "void");
    assert.equal(dependencyState(dep({ open: false, claimed: false, notPlanned: true })), "void");
  });

  test("全部做完才能认领；写错、还有子单时不认领", () => {
    const with_ = (over: Partial<Issue>) => claimOffer(task({ claims: [], issue: issue({ labels: { "auto:queued": 10 }, ...over }) }), "me");
    const ready = dep({ doneLabel: true, pr: "open" });
    assert.ok(with_({ dependencies: [ready, ready] }));
    assert.equal(with_({ dependencies: [ready, dep()] }), undefined);
    assert.equal(with_({ dependencies: "unreadable" }), undefined);
    assert.equal(with_({ hasOpenChildren: true }), undefined);
  });

  test("排队时依赖写错或前置作废要留言，而且只留一次", () => {
    const t = task({ claims: [], issue: issue({ labels: { "auto:queued": 10 }, dependencies: [dep({ pr: "closed" })] }) });
    assert.deepEqual(run(t), [{ type: "note", target: "issue", key: "waiting", value: "void:1" }]);
    assert.deepEqual(run({ ...t, notes: { waiting: "void:1" } }), []);
  });

  test("开工后前置作废就停下；继续之后不为同一个再停", () => {
    const dependencies = [dep({ pr: "closed" })];
    const t = task({ issue: issue({ dependencies }) });
    assert.equal(stopReason(run(t)), "dependency_void");
    const journal = events({ type: "stop", reason: "dependency_void", voided: [1] }, { type: "continue", labelAt: 50 });
    assert.deepEqual(started(run({ ...t, journal })), ["dev"]);
  });

  test("前置冲突：先让会话合，合不了就停；合完后也必须给出 finished 且工作树干净才进开发", () => {
    const conflict = { clean: true, base: "conflict" } as const;
    assert.deepEqual(started(run(task(), local([], conflict))), ["base"]);
    assert.equal(stopReason(run(task(), local([worked("base/0/0", { kind: "finished" })], conflict))), "dependency_conflict");
    // 即使 base 已变为 ready，只要本机启动过 base 会话且未给 finished，仍先追问再进开发
    assert.deepEqual(
      run(task(), local([worked("base/0/0", { kind: "malformed" })], { clean: true, base: "ready" })),
      [{ type: "send", session: "s1", key: "issue:1/1/base/0/0/ask", prompt: "result" }],
    );
    // base 给了 finished 但工作树脏，先 tidy 清理干净再进开发
    assert.deepEqual(
      run(task(), local([worked("base/0/0", { kind: "finished" })], { clean: false, base: "ready" })),
      [{ type: "send", session: "s1", key: "issue:1/1/base/0/tidy/0", prompt: "tidy" }],
    );
    // base 给了 finished 且工作树干净，正式进入 dev
    assert.deepEqual(
      started(run(task(), local([worked("base/0/0", { kind: "finished" })], { clean: true, base: "ready" }))),
      ["dev"],
    );
  });

  test("已完成的单：前置都进主干就改目标，没进就写明先合并谁", () => {
    const stacked = (dependencies: Dependency[]) => done({ stacked: true }, { dependencies });
    assert.deepEqual(run(stacked([dep({ open: false, pr: "merged" })])), [{ type: "retarget" }]);
    // 之前写过先合并谁，改目标时一并更新，免得误导人
    assert.deepEqual(run({ ...stacked([dep({ open: false, pr: "merged" })]), notes: { "merge-order": "1" } }), [
      { type: "note", target: "pr", key: "merge-order", value: "landed" },
      { type: "retarget" },
    ]);
    assert.deepEqual(run(stacked([dep({ doneLabel: true, pr: "open" }), dep({ number: 2, open: false, pr: "merged" })])), [
      { type: "note", target: "pr", key: "merge-order", value: "1" },
    ]);
  });
});

describe("名额", () => {
  const limits: Limits = { total: 2, perProject: {} };
  const queued = (n: number, over: Partial<Task> = {}) => task({ ref: `issue:${n}`, claims: [], issue: issue({ labels: { "auto:queued": n } }), ...over });
  const claims = (tasks: Task[], l = limits) => plan(tasks, "me", l).claims.map((c) => c.ref);

  test("先到先得，不超过上限", () => {
    assert.deepEqual(claims([queued(30), queued(20), queued(10)]), ["issue:10", "issue:20"]);
  });

  test("停下的单占名额，完成的不占", () => {
    const stopped = task({ journal: events({ type: "stop", reason: "no_result" }) });
    assert.deepEqual(claims([stopped, queued(10), queued(20)]), ["issue:10"]);
    assert.deepEqual(claims([done(), queued(10), queued(20)]), ["issue:10", "issue:20"]);
  });

  test("别的机器的单不占本机名额", () => {
    assert.equal(claims([task({ claims: [claim({ machine: "b" })] }), queued(10), queued(20)]).length, 2);
  });

  test("项目上限和合计上限同时满足，某个项目满了不挡别的项目", () => {
    const tasks = [queued(10), queued(20), queued(30, { project: "q" })];
    assert.deepEqual(claims(tasks, { total: 2, perProject: { p: 1 } }), ["issue:10", "issue:30"]);
    assert.deepEqual(claims(tasks, { perProject: { p: 1 } }), ["issue:10", "issue:30"]);
  });

  test("完成后要求继续的单排在新单前面", () => {
    const again = done({ labels: { ...READY, "auto:resume": 99 } });
    const result = plan([queued(10), again], "me", { total: 1, perProject: {} });
    assert.deepEqual(result, { grants: ["issue:1"], claims: [] });
  });

  test("接手已完成的单不需要名额，接手没做完的需要", () => {
    const release = { "auto:release": 50 };
    const none: Limits = { total: 0, perProject: {} };
    const other = { claims: [claim({ machine: "b" })] };
    assert.equal(claims([{ ...done({}, { labels: { "auto:done": 21, ...release } }), ...other }], none).length, 1);
    assert.equal(claims([task({ ...other, issue: issue({ labels: release }) })], none).length, 0);
  });

  test("标签刚去掉、还没记下来时先不让出名额", () => {
    const off = checking({ labels: {} });
    assert.equal(stageOf(off), "off");
    assert.deepEqual(claims([off, queued(10)], { total: 1, perProject: {} }), []);
  });

  test("本机不接新单时：不认领新单、不接受转交、也不分配继续名额", () => {
    const release = { "auto:release": 50 };
    const other = { claims: [claim({ machine: "b" })] };
    const tasks = [
      queued(10),
      task({ ref: "issue:2", ...other, issue: issue({ labels: release }) }),
      { ...done({}, { labels: { "auto:done": 21, ...release } }), ref: "issue:3", ...other },
      done({ labels: { ...READY, "auto:resume": 99 } }),
    ];
    assert.deepEqual(plan(tasks, "me", { total: 5, perProject: {}, paused: true }), { grants: [], claims: [] });
  });

  test("已暂停的项目不接新单也不分配继续名额，但已占名额仍计入合计上限", () => {
    const pausedInProgress = task({ ref: "issue:1", project: "p" });
    const pausedResume = done({ labels: { ...READY, "auto:resume": 99 } });
    pausedResume.ref = "issue:2";
    const pausedQueued = queued(10, { project: "p" });
    const otherQueued1 = queued(20, { project: "q" });
    const otherQueued2 = queued(30, { project: "q" });
    const pausedProjects = new Set(["p"]);
    assert.deepEqual(
      plan([pausedInProgress, pausedResume, pausedQueued, otherQueued1, otherQueued2], "me", { total: 2, perProject: {}, pausedProjects }),
      { grants: [], claims: [{ ref: "issue:20", offer: { round: 1, fresh: true, since: 20 } }] },
    );
  });
});

describe("开发", () => {
  test("准备好分支再开工", () => {
    assert.deepEqual(run(task(), { sessions: [] }).at(-1), { type: "prepare-base" });
    assert.deepEqual(started(run(task())), ["dev"]);
  });

  test("有了 PR：先打 auto:pr，再记录，然后进入检查", () => {
    const t = task({ pr: pr({ labels: {} }) });
    const l = local([worked("dev/0/0", { kind: "finished" })]);
    assert.deepEqual(run(t, l).at(-1), { type: "label", target: "pr", add: ["auto:pr"], remove: [] });
    assert.deepEqual(appended(run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), l)), [{ type: "adopted" }]);
  });

  for (const [name, outcome, reason] of [
    ["有问题要问", { kind: "question" }, "needs_answer"],
    ["认为不用做", { kind: "declined" }, "needs_answer"],
    ["没有 PR 也没有说明", { kind: "finished" }, "no_result"],
  ] as const) {
    test(`会话结束却${name}：${reason}`, () => assert.equal(stopReason(run(task(), local([worked("dev/0/0", outcome)]))), reason));
  }

  test("开发会话未按格式给出结果：先在原会话追问上限次数，再换新会话，还不行才停", () => {
    const cfg = settings({ asks: 3, retries: 1 });
    const k0 = "issue:1/1/dev/0/0";
    const s1 = worked("dev/0/0", { kind: "malformed" });
    assert.deepEqual(run(task(), local([s1]), { settings: cfg }), [{ type: "send", session: "s1", key: `${k0}/ask`, prompt: "result" }]);
    const ask1 = { ...s1, turns: [...s1.turns, { key: `${k0}/ask`, outcome: { kind: "malformed" } as const }] };
    assert.deepEqual(run(task(), local([ask1]), { settings: cfg }), [{ type: "send", session: "s1", key: `${k0}/ask/2`, prompt: "result" }]);
    const ask2 = { ...ask1, turns: [...ask1.turns, { key: `${k0}/ask/2`, outcome: { kind: "malformed" } as const }] };
    assert.deepEqual(run(task(), local([ask2]), { settings: cfg }), [{ type: "send", session: "s1", key: `${k0}/ask/3`, prompt: "result" }]);
    const ask3 = { ...ask2, turns: [...ask2.turns, { key: `${k0}/ask/3`, outcome: { kind: "malformed" } as const }] };
    assert.deepEqual(started(run(task(), local([ask3]), { settings: cfg })), ["dev"]);
    // 新会话同样享有追问，追问用完仍 malformed 才停 no_result
    const k1 = "issue:1/1/dev/0/1";
    const s2 = session({
      id: "s2",
      turns: [
        { key: k1, outcome: { kind: "malformed" } },
        { key: `${k1}/ask`, outcome: { kind: "malformed" } },
        { key: `${k1}/ask/2`, outcome: { kind: "malformed" } },
        { key: `${k1}/ask/3`, outcome: { kind: "malformed" } },
      ],
    });
    assert.equal(stopReason(run(task(), local([ask3, s2]), { settings: cfg })), "no_result");
    // 已建出 PR 但本机开发会话未给 finished（malformed/crashed/paused）时不直接推进，仍走追问/重试/续接
    assert.deepEqual(
      run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), local([s1]), { settings: cfg }),
      [{ type: "send", session: "s1", key: `${k0}/ask`, prompt: "result" }],
    );
    assert.deepEqual(
      started(run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), local([worked("dev/0/0", { kind: "crashed" })]), { settings: cfg })),
      ["dev"],
    );
    assert.deepEqual(
      run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), local([worked("dev/0/0", { kind: "paused" })]), { settings: cfg }),
      [{ type: "send", session: "s1", key: "issue:1/1/dev/0/1", prompt: "dev" }],
    );
    // 已建出 PR 且回复 finished 但工作树不干净时，先 tidy 再 adopted
    assert.deepEqual(
      run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), local([worked("dev/0/0", { kind: "finished" })], { clean: false, base: "ready" }), { settings: cfg }),
      [{ type: "send", session: "s1", key: "issue:1/1/dev/0/tidy/0", prompt: "tidy" }],
    );
    // 转交接手或无 Issue 的 PR（本机当前轮次未启动过开发会话）时，直接 adopted
    assert.deepEqual(appended(run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), local([]), { settings: cfg })), [{ type: "adopted" }]);
    // asks 为 0 时不追问，直接新开会话重试
    assert.deepEqual(started(run(task(), local([s1]), { settings: settings({ asks: 0, retries: 1 }) })), ["dev"]);
  });

  test("崩溃重试一次，再崩溃才算失败", () => {
    const first = worked("dev/0/0");
    assert.deepEqual(started(run(task(), local([first]))), ["dev"]);
    assert.equal(stopReason(run(task(), local([first, worked("dev/0/1", { kind: "crashed" }, { id: "s2" })]))), "session_crashed");
  });

  test("有没推送的代码：先让原会话处理并按输出协议结案，不丢弃", () => {
    const dirty = { clean: false, base: "ready" } as const;
    const clean = { clean: true, base: "ready" } as const;
    const s = worked("dev/0/0", { kind: "finished" });
    assert.deepEqual(started(run(task(), local([s], dirty))), ["tidy"]);
    // tidy 回复 question -> needs_answer，而不是 unpushed
    const tidyQuestion = { ...s, turns: [...s.turns, { key: "issue:1/1/dev/0/tidy/0", outcome: { kind: "question" } as const }] };
    assert.equal(stopReason(run(task(), local([tidyQuestion], dirty))), "needs_answer");
    // tidy 未按格式回复（即使工作树已干净）-> 先走 asks 追问
    const tidyMalformed = { ...s, turns: [...s.turns, { key: "issue:1/1/dev/0/tidy/0", outcome: { kind: "malformed" } as const }] };
    assert.deepEqual(
      run(task({ pr: pr({ labels: { "auto:pr": 12 } }) }), local([tidyMalformed], clean)),
      [{ type: "send", session: "s1", key: "issue:1/1/dev/0/tidy/0/ask", prompt: "result" }],
    );
    // tidy 崩溃先按 retries 重试一次
    const tidyCrashed = { ...s, turns: [...s.turns, { key: "issue:1/1/dev/0/tidy/0", outcome: { kind: "crashed" } as const }] };
    assert.deepEqual(
      run(task(), local([tidyCrashed], dirty)),
      [{ type: "send", session: "s1", key: "issue:1/1/dev/0/tidy/1", prompt: "tidy" }],
    );
    // tidy 明确回复 finished 但工作树仍脏 -> unpushed
    const tidied = { ...s, turns: [...s.turns, { key: "issue:1/1/dev/0/tidy/0", outcome: { kind: "finished" } as const }] };
    assert.equal(stopReason(run(task(), local([tidied], dirty))), "unpushed");
  });

  test("停下后重新打 auto:queued，续接原来的会话", () => {
    const journal = events({ type: "stop", reason: "needs_answer" });
    const l = local([worked("dev/0/0", { kind: "question" })]);
    const t = task({ journal, issue: issue({ labels: { "auto:blocked": 20, "auto:queued": 30 } }) });
    assert.deepEqual(appended(run(t, l)), [{ type: "continue", labelAt: 30 }]);
    const resumed = run({ ...t, journal: [...journal, ...events({ type: "continue", labelAt: 30 })] }, l);
    assert.deepEqual(resumed.at(-1), { type: "send", session: "s1", key: "issue:1/1/dev/1/0", prompt: "dev" });
  });
});

describe("检查", () => {
  test("CI 没跑完时等着，不开审核", () => assert.deepEqual(run(checking({ ci: "pending" })), []));

  test("CI 一直没出现：先等，等够了停下", () => {
    assert.deepEqual(run(checking({ ci: "none" })), []);
    assert.equal(stopReason(run(checking({ ci: "none", headAt: NOW - 31 * MINUTE }))), "ci_missing");
  });

  test("不要求 CI 时直接审核", () => {
    assert.deepEqual(started(run(checking({ ci: "failed" }), local(), { settings: settings({ requireCi: false }) })), ["review", "review"]);
  });

  test("审核同时进行或依次进行", () => {
    assert.deepEqual(started(run(checking())), ["review", "review"]);
    assert.deepEqual(started(run(checking(), local(), { settings: settings({ reviewInParallel: false }) })), ["review"]);
  });

  test("可合并状态还没算出来时不下结论", () => assert.deepEqual(run(checking({ mergeable: "unknown", verdicts: FAILED_A })), []));

  test("还有审核在跑就等，全部结束才发布结论", () => {
    const a = reviewed("a", { kind: "verdict", head: "h1", pass: true });
    const running = reviewed("b", { kind: "malformed" }, { state: "running", lastActivityAt: NOW });
    assert.deepEqual(run(checking(), local([a, running])), []);
    const b = reviewed("b", { kind: "verdict", head: "h1", pass: false });
    assert.deepEqual(run(checking(), local([a, b])), [
      { type: "verdict", verdict: verdict("a", true) }, { type: "verdict", verdict: verdict("b", false) },
    ]);
  });

  test("审核期间有新提交：旧审核停掉，旧结论不算", () => {
    const old = reviewed("a", { kind: "malformed" }, { state: "running", lastActivityAt: NOW });
    assert.deepEqual(run(checking({ head: "h2" }), local([old])), [{ type: "stop", session: "ra" }]);
    assert.deepEqual(started(run(checking({ head: "h2", verdicts: [verdict("a", true), verdict("b", true)] }))), ["review", "review"]);
  });

  test("审核会话改了文件：结论作废，恢复工作树", () => {
    const a = reviewed("a", { kind: "verdict", head: "h1", pass: true });
    const dirty = { clean: false, base: "ready" } as const;
    assert.deepEqual(run(checking(), local([a], dirty)), [{ type: "discard-reviews", sessions: ["ra"] }]);
    // 审核期间有别的会话动过，就可能是人的代码，不能恢复
    const human = session({ id: "h", lastActivityAt: NOW - 35 * MINUTE });
    assert.deepEqual(started(run(checking(), local([a, human], dirty))), ["tidy"]);
  });

  test("没有结论：按上限追问，再换新会话，还没有就停", () => {
    const only = settings({ reviewers: [{ id: "a", ...agent }], asks: 2 });
    const bad = reviewed("a", { kind: "malformed" });
    const baseKey = bad.turns[0]!.key;
    const ask1 = `${baseKey}/ask`;
    const ask2 = `${baseKey}/ask/2`;
    assert.deepEqual(run(checking(), local([bad]), { settings: only }), [{ type: "send", session: "ra", key: ask1, prompt: "verdict" }]);
    const asked1 = { ...bad, turns: [...bad.turns, { key: ask1, outcome: { kind: "malformed" } as const }] };
    assert.deepEqual(run(checking(), local([asked1]), { settings: only }), [{ type: "send", session: "ra", key: ask2, prompt: "verdict" }]);
    const asked2 = { ...asked1, turns: [...asked1.turns, { key: ask2, outcome: { kind: "malformed" } as const }] };
    assert.deepEqual(started(run(checking(), local([asked2]), { settings: only })), ["review"]);
    const second = worked("review/0/h1/first/a/1", { kind: "crashed" }, { id: "r2", role: "review" });
    assert.equal(stopReason(run(checking(), local([asked2, second]), { settings: only })), "no_verdict");
  });

  test("全过就完成：先 PR 后 Issue 打标签，再交给人", () => {
    const passed = { verdicts: [verdict("a", true), verdict("b", true)] };
    assert.deepEqual(appended(run(checking(passed))), [{ type: "done", head: "h1" }]);
    assert.deepEqual(run(checking(passed, { type: "done", head: "h1" })), [
      { type: "label", target: "pr", add: ["auto:ready"], remove: ["auto:reviewing"] },
      { type: "label", target: "issue", add: ["auto:done"], remove: ["auto:in-progress"] },
      { type: "append", entry: { type: "handed-over" } },
    ]);
  });

  test("还没打上 ready 就来了新提交，要重新检查", () => {
    assert.equal(stageOf(checking({ head: "h2" }, { type: "done", head: "h1" })), "checking");
  });
});

describe("草稿 PR", () => {
  test("自己开的草稿不认领，转成正式才开始", () => {
    const own = (draft: boolean): Task => ({ ref: "pr:9", project: "p", pr: pr({ draft, labels: { "auto:pr": 10 } }), claims: [], journal: [], notes: {} });
    assert.equal(claimOffer(own(true), "me"), undefined);
    assert.ok(claimOffer(own(false), "me"));
  });

  test("检查中的 PR 是草稿就等着，并留言一次", () => {
    assert.deepEqual(run(checking({ draft: true })), [{ type: "note", target: "pr", key: "draft", value: "1" }]);
    assert.deepEqual(run({ ...checking({ draft: true }), notes: { draft: "1" } }), []);
  });
});

describe("返工", () => {
  const cause = (actions: Action[]) => appended(actions).flatMap((e) => (e.type === "rework" ? [e.cause] : []))[0];

  test("四种原因", () => {
    assert.equal(cause(run(checking({ mergeable: "conflict" }))), "conflict");
    assert.equal(cause(run(checking({ ci: "failed" }))), "ci");
    assert.equal(cause(run(checking({ feedback: ["c1"] }))), "feedback");
    assert.equal(cause(run(checking({ verdicts: FAILED_A }))), "review");
  });

  test("返工表只数审核不过，用完就停；别的原因不算在内", () => {
    assert.equal(cause(run(checking({ verdicts: FAILED_A }, ...reworks(3), ...reworks(9, "feedback")))), "review");
    assert.equal(stopReason(run(checking({ verdicts: FAILED_A }, ...reworks(4)))), "rework_exhausted");
    assert.equal(cause(run(checking({ ci: "failed" }, ...reworks(4)))), "ci");
  });

  test("CI 和冲突合起来连续 5 次没修好就停，人工评论不限次数", () => {
    const mixed = [...reworks(3, "ci"), ...reworks(2, "conflict")];
    assert.equal(cause(run(checking({ ci: "failed" }, ...reworks(4, "ci")))), "ci");
    assert.equal(stopReason(run(checking({ ci: "failed" }, ...mixed))), "fix_exhausted");
    assert.equal(stopReason(run(checking({ mergeable: "conflict" }, ...mixed))), "fix_exhausted");
    assert.equal(cause(run(checking({ feedback: ["c1"] }, ...reworks(20, "feedback")))), "feedback");
  });

  test("进了审核或人评论过，就重新数", () => {
    const five = reworks(5, "ci");
    assert.equal(cause(run(checking({ ci: "failed" }, ...five, ...reworks(1)))), "ci");
    assert.equal(cause(run(checking({ ci: "failed" }, ...five, ...reworks(1, "feedback")))), "ci");
    // 评论和 CI 失败同时出现，一次处理
    assert.equal(cause(run(checking({ ci: "failed", feedback: ["c1"] }, ...five))), "ci");
    // 审核期间主干变了：这个提交审核过，说明 CI 修好过
    assert.equal(cause(run(checking({ mergeable: "conflict", verdicts: [verdict("a", true)] }, ...five))), "conflict");
    assert.equal(cause(run(checking({ ci: "failed", verdicts: [{ ...verdict("a", true), head: "old1" }] }, ...five))), "ci");
    assert.equal(stopReason(run(checking({ ci: "failed", verdicts: [{ ...verdict("a", true), head: "old0" }] }, ...five))), "fix_exhausted");
  });

  test("处理过的评论不再触发", () => {
    const handled: JournalEntry[] = [{ type: "rework", cause: "ci", head: "h0", feedback: ["c1"] }, { type: "rework-end", result: "pushed" }];
    assert.deepEqual(started(run(checking({ feedback: ["c1"] }, ...handled))), ["review", "review"]);
  });

  /** 前面审核不过 before 次，正在处理的是 cause */
  const fixing = (before: number, head = "h1", cause: ReworkCause = "review") =>
    checking({ head, labels: { "auto:pr": 12, "auto:fixing": 13 } }, ...reworks(before), { type: "rework", cause, head: "h1", feedback: [] });

  test("按返工表回最近改代码的会话（包括人开的），或开新会话", () => {
    const mine = worked("dev/0/0", { kind: "finished" }, { lastActivityAt: NOW - 80 * MINUTE });
    const human = session({ id: "human", lastActivityAt: NOW - 50 * MINUTE });
    assert.deepEqual(run(fixing(0), local([mine, human])).at(-1), { type: "send", session: "human", key: "issue:1/1/rework/0/1/0", prompt: "rework" });
    const fresh = run(fixing(2), local([mine])).at(-1);
    assert.ok(fresh?.type === "start" && fresh.agent.model === "neon");
  });

  test("CI、冲突和评论不看返工表，都回最近改代码的会话", () => {
    const mine = worked("dev/0/0", { kind: "finished" }, { lastActivityAt: NOW - 80 * MINUTE });
    for (const cause of ["ci", "conflict", "feedback"] as const) {
      const next = run(fixing(3, "h1", cause), local([mine])).at(-1);
      assert.ok(next?.type === "send" && next.session === mine.id);
    }
  });

  test("原会话不在本机时开新会话", () => assert.equal(run(fixing(0)).at(-1)?.type, "start"));

  test("结束后：有提交也必须给出有效结论且工作树干净才重新检查；说明不用改就复审，审核/评论无提交回复完成也放行，CI/冲突未解决算失败", () => {
    const ended = (outcome: Outcome) => local([worked("rework/0/1/0", outcome)]);
    assert.deepEqual(appended(run(fixing(0, "h2"), ended({ kind: "finished" }))), [{ type: "rework-end", result: "pushed" }]);
    // 已有新提交但会话未给 finished（malformed/crashed/paused）时不直接推进
    assert.deepEqual(
      run(fixing(0, "h2"), ended({ kind: "malformed" })),
      [{ type: "send", session: "s1", key: "issue:1/1/rework/0/1/0/ask", prompt: "result" }],
    );
    assert.deepEqual(started(run(fixing(0, "h2"), ended({ kind: "crashed" }))), ["rework"]);
    assert.deepEqual(
      run(fixing(0, "h2"), ended({ kind: "paused" })),
      [{ type: "send", session: "s1", key: "issue:1/1/rework/0/1/1", prompt: "rework" }],
    );
    // 已有新提交且回复 finished 但工作树仍脏，先 tidy 清理干净再 rework-end
    assert.deepEqual(
      run(fixing(0, "h2"), local([worked("rework/0/1/0", { kind: "finished" })], { clean: false, base: "ready" })),
      [{ type: "send", session: "s1", key: "issue:1/1/rework/0/1/tidy/0", prompt: "tidy" }],
    );
    // 已有新提交但本机本次返工未启动过会话（转交/外部推送），直接结束返工
    assert.deepEqual(appended(run(fixing(0, "h2"), local([]))), [{ type: "rework-end", result: "pushed" }]);
    // 推了新提交却回复 declined：按有新提交重审，不跳过代码变更
    assert.deepEqual(appended(run(fixing(0, "h2"), ended({ kind: "declined" }))), [{ type: "rework-end", result: "pushed" }]);
    assert.deepEqual(appended(run(fixing(0), ended({ kind: "declined" }))), [{ type: "rework-end", result: "declined" }]);
    assert.deepEqual(appended(run(fixing(0), ended({ kind: "finished" }))), [{ type: "rework-end", result: "updated" }]);
    assert.equal(stopReason(run(checking({ head: "h1", ci: "failed", labels: { "auto:pr": 12, "auto:fixing": 13 } }, { type: "rework", cause: "ci", head: "h1", feedback: [] }), ended({ kind: "finished" }))), "no_result");
    assert.equal(stopReason(run(fixing(0), ended({ kind: "question" }))), "needs_answer");
  });

  test("不用改时只由没过的审核者复审；复审仍不过就等人", () => {
    const declined: JournalEntry[] = [{ type: "rework", cause: "review", head: "h1", feedback: [] }, { type: "rework-end", result: "declined" }];
    const again = run(checking({ verdicts: FAILED_A }, ...declined));
    assert.deepEqual(again.flatMap((a) => (a.type === "start" ? [`${a.prompt}:${a.reviewer}`] : [])), ["recheck:a"]);
    assert.equal(stopReason(run(checking({ verdicts: [...FAILED_A, verdict("a", false, 0)] }, ...declined))), "disputed");
    assert.deepEqual(appended(run(checking({ verdicts: [...FAILED_A, verdict("a", true, 0)] }, ...declined))), [{ type: "done", head: "h1" }]);
  });

  test("审核或人工评论返工无新提交但工作树干净回复 finished 时，由未通过的审核者复审；CI/冲突需实际解决", () => {
    const ended = (n: number) => local([worked(`rework/0/${n}/0`, { kind: "finished" })]);
    const entered = run(checking({ verdicts: FAILED_A }));
    assert.deepEqual(appended(entered), [{ type: "rework", cause: "review", head: "h1", feedback: [] }]);

    // 审核返工：无新提交但工作树干净回复 finished -> updated
    const fixingMeta = checking(
      { head: "h1", labels: { "auto:pr": 12, "auto:fixing": 13 }, verdicts: FAILED_A },
      { type: "rework", cause: "review", head: "h1", feedback: [] },
    );
    assert.deepEqual(appended(run(fixingMeta, ended(1))), [{ type: "rework-end", result: "updated" }]);
    // 工作树不干净时先 tidy，不直接 updated
    assert.equal(run(fixingMeta, local([worked("rework/0/1/0", { kind: "finished" })], { clean: false, base: "ready" })).at(-1)?.type, "send");

    // 回到 checking：只让未通过的 a 以 recheck-meta 复审，已通过的 b 不重审
    const updated1: JournalEntry[] = [
      { type: "rework", cause: "review", head: "h1", feedback: [] },
      { type: "rework-end", result: "updated" },
    ];
    const recheck1 = run(checking({ verdicts: FAILED_A }, ...updated1));
    assert.deepEqual(
      recheck1.flatMap((a) => (a.type === "start" ? [`${a.prompt}:${a.reviewer}:${a.key}`] : [])),
      ["recheck-meta:a:issue:1/1/review/0/h1/recheck-1/a/0"],
    );
    // 复审通过 -> 完成
    assert.deepEqual(appended(run(checking({ verdicts: [...FAILED_A, verdict("a", true, "0:1")] }, ...updated1))), [{ type: "done", head: "h1" }]);

    // 第一次复审仍不通过 -> 进入第二次返工，再次无提交完成 -> 第二次 recheck-meta
    const afterReject1 = run(checking({ verdicts: [...FAILED_A, verdict("a", false, "0:1")] }, ...updated1));
    assert.deepEqual(appended(afterReject1), [{ type: "rework", cause: "review", head: "h1", feedback: [] }]);
    const updated2: JournalEntry[] = [
      ...updated1,
      { type: "rework", cause: "review", head: "h1", feedback: [] },
      { type: "rework-end", result: "updated" },
    ];
    const recheck2 = run(checking({ verdicts: [...FAILED_A, verdict("a", false, "0:1")] }, ...updated2));
    assert.deepEqual(
      recheck2.flatMap((a) => (a.type === "start" ? [`${a.prompt}:${a.reviewer}:${a.key}`] : [])),
      ["recheck-meta:a:issue:1/1/review/0/h1/recheck-2/a/0"],
    );

    // 人工评论返工无新提交但工作树干净回复 finished -> updated
    const feedbackMeta = checking(
      { head: "h1", labels: { "auto:pr": 12, "auto:fixing": 13 } },
      { type: "rework", cause: "feedback", head: "h1", feedback: ["c1"] },
    );
    assert.deepEqual(appended(run(feedbackMeta, ended(1))), [{ type: "rework-end", result: "updated" }]);

    // CI 仍失败 / 冲突仍在且无新提交 -> no_result
    for (const cause of ["ci", "conflict"] as const) {
      const unresolved = checking(
        {
          head: "h1",
          ci: cause === "ci" ? "failed" : "passed",
          mergeable: cause === "conflict" ? "conflict" : "clean",
          labels: { "auto:pr": 12, "auto:fixing": 13 },
        },
        { type: "rework", cause, head: "h1", feedback: [] },
      );
      assert.equal(stopReason(run(unresolved, ended(1))), "no_result");
    }

    // CI 偶发失败重跑变绿、或冲突自行消失时，工作树干净且回复 finished -> resolved
    const ciPassed = checking(
      { head: "h1", ci: "passed", labels: { "auto:pr": 12, "auto:fixing": 13 } },
      { type: "rework", cause: "ci", head: "h1", feedback: [] },
    );
    assert.deepEqual(appended(run(ciPassed, ended(1))), [{ type: "rework-end", result: "resolved" }]);

    const conflictGone = checking(
      { head: "h1", mergeable: "clean", labels: { "auto:pr": 12, "auto:fixing": 13 } },
      { type: "rework", cause: "conflict", head: "h1", feedback: [] },
    );
    assert.deepEqual(appended(run(conflictGone, ended(1))), [{ type: "rework-end", result: "resolved" }]);
  });

  test("关掉返工：冲突等答复，CI 和审核不过算失败，评论不触发", () => {
    const off = { settings: settings({ rework: { ...settings().rework, enabled: false } }) };
    assert.equal(stopReason(run(checking({ mergeable: "conflict" }), local(), off)), "conflict");
    assert.equal(stopReason(run(checking({ ci: "failed" }), local(), off)), "ci_failed");
    assert.equal(stopReason(run(checking({ verdicts: FAILED_A }), local(), off)), "review_rejected");
    assert.deepEqual(started(run(checking({ feedback: ["c1"] }), local(), off)), ["review", "review"]);
    // 人要求继续，就让没过的审核者重审，不拿旧结论再判一次失败
    const again = checking({ verdicts: FAILED_A }, { type: "stop", reason: "review_rejected" }, { type: "continue", labelAt: 30 });
    assert.deepEqual(started(run(again, local(), off)), ["recheck"]);
  });
});

describe("人介入", () => {
  const stopped = (prOver: Partial<PullRequest> = {}) =>
    task({
      issue: issue({ labels: { "auto:failed": 20 } }), pr: pr({ labels: { "auto:pr": 12, "auto:stopped": 20 }, ...prOver }),
      journal: events({ type: "adopted" }, ...reworks(4), { type: "stop", reason: "rework_exhausted" }),
    });

  test("只推代码或只评论不会自动继续", () => assert.deepEqual(run(stopped({ head: "h2", feedback: ["c1"] })), []));

  test("打 auto:resume 后继续，返工次数从零算", () => {
    const t = stopped({ labels: { "auto:pr": 12, "auto:stopped": 20, "auto:resume": 30 }, verdicts: FAILED_A });
    assert.deepEqual(appended(run(t)), [{ type: "continue", labelAt: 30 }]);
    const next = run({ ...t, journal: [...t.journal, ...events({ type: "continue", labelAt: 30 })] });
    assert.deepEqual(next[0], { type: "label", target: "pr", add: ["auto:reviewing"], remove: ["auto:resume", "auto:stopped"] });
    assert.deepEqual(appended(next), [{ type: "rework", cause: "review", head: "h1", feedback: [] }]);
  });

  test("用过的 auto:resume 没来得及移除，也不会重复清零", () => {
    const t = stopped({ labels: { "auto:pr": 12, "auto:resume": 30 } });
    t.journal = [...events({ type: "adopted" }, { type: "continue", labelAt: 30 }, { type: "stop", reason: "no_result" })];
    assert.deepEqual(appended(run(t)), []);
  });

  test("交给人之后，冲突、新提交、评论、CI 失败、去掉标签，都不动", () => {
    for (const change of [{ mergeable: "conflict" }, { head: "h2" }, { feedback: ["c"] }, { ci: "failed" }, { labels: { "auto:pr": 12 } }] as const) {
      assert.deepEqual(run(done(change as Partial<PullRequest>)), []);
    }
  });

  test("完成后打 auto:resume：没名额就等，标签不变；有名额才继续", () => {
    const t = done({ labels: { ...READY, "auto:resume": 99 } });
    assert.deepEqual(run(t), []);
    assert.deepEqual(run(t, local(), { granted: true }), [{ type: "append", entry: { type: "continue", labelAt: 99 } }]);
  });

  test("去掉 auto:pr 就停手；打回去还要 auto:resume 才继续", () => {
    const running = worked("dev/0/0", undefined, { state: "running", lastActivityAt: NOW });
    assert.deepEqual(run(checking({ labels: { "auto:reviewing": 13 } }), local([running])), [
      { type: "stop", session: "s1" },
      { type: "label", target: "pr", add: [], remove: ["auto:reviewing"] },
      { type: "label", target: "issue", add: [], remove: ["auto:in-progress"] },
      { type: "append", entry: { type: "off" } },
    ]);
    const back = (labels: PullRequest["labels"]) => task({ issue: issue({ labels: {} }), pr: pr({ labels }), journal: events({ type: "adopted" }, { type: "off" }) });
    assert.deepEqual(run(back({ "auto:pr": 50 }), local(), { granted: true }), []);
    assert.deepEqual(appended(run(back({ "auto:pr": 50, "auto:resume": 51 }), local(), { granted: true })), [{ type: "continue", labelAt: 51 }]);
  });

  test("有 PR 时在 Issue 上打 auto:queued：移除并提示去 PR 上打", () => {
    const t = stopped();
    t.issue!.labels["auto:queued"] = 40;
    assert.deepEqual(run(t), [
      { type: "note", target: "issue", key: "use-resume", value: "40" },
      { type: "label", target: "issue", add: [], remove: ["auto:queued"] },
    ]);
  });

  test("状态标签被改乱会恢复", () => {
    const t = checking({ ci: "pending", labels: { "auto:pr": 12, "auto:stopped": 40 } });
    t.issue!.labels = { "auto:failed": 41 };
    assert.deepEqual(run(t), [
      { type: "label", target: "pr", add: ["auto:reviewing"], remove: ["auto:stopped"] },
      { type: "label", target: "issue", add: ["auto:in-progress"], remove: ["auto:failed"] },
    ]);
  });

  test("人 30 分钟内在会话里说过话：不续接、不判失败", () => {
    const l = (minutes: number) => local([worked("dev/0/0", { kind: "finished" }, { humanAt: NOW - minutes * MINUTE })]);
    assert.deepEqual(run(task(), l(10)), []);
    assert.equal(stopReason(run(task(), l(31))), "no_result");
  });
});

describe("会话", () => {
  test("读不到状态时什么都不启动", () => assert.deepEqual(run(task(), local([worked("dev/0/0", undefined, { state: "unknown" })])), []));

  test("卡死：先停；停不掉才算失败；期间不启动新会话", () => {
    const stuck = worked("dev/0/0", undefined, { state: "running", lastActivityAt: NOW - 61 * MINUTE });
    assert.deepEqual(run(task(), local([stuck])), [{ type: "stop", session: "s1" }]);
    assert.deepEqual(run(task(), local([{ ...stuck, stopRequestedAt: NOW - MINUTE }])), []);
    assert.equal(stopReason(run(task(), local([{ ...stuck, stopRequestedAt: NOW - 6 * MINUTE }]))), "session_stuck");
  });

  test("额度用完：打标签，状态不变；到恢复时间加缓冲后自动发继续，暂停时不发；会话继续后移除标签", () => {
    const until = NOW + 10 * MINUTE;
    const held = local([worked("dev/0/0", undefined, { state: "quota", quotaUntil: until })]);
    assert.deepEqual(run(task(), held), [{ type: "label", target: "issue", add: ["auto:quota"], remove: [] }]);
    const t = task({ issue: issue({ labels: { "auto:in-progress": 11, "auto:quota": 12 } }) });
    // 未到恢复时间 + 缓冲：不发 resume
    assert.deepEqual(run(t, held, { now: until + QUOTA_RESUME_BUFFER - 1 }), []);
    // 到点：自动发 resume
    assert.deepEqual(run(t, held, { now: until + QUOTA_RESUME_BUFFER }), [{ type: "resume", session: "s1" }]);
    // 本机或项目暂停时：到点也不发 resume
    assert.deepEqual(run(t, held, { now: until + QUOTA_RESUME_BUFFER, paused: true }), []);
    const running = local([worked("dev/0/0", undefined, { state: "running", lastActivityAt: NOW })]);
    assert.deepEqual(run(t, running), [{ type: "label", target: "issue", add: [], remove: ["auto:quota"] }]);
  });

  test("额度没恢复时，不用同一账号开新会话", () => {
    assert.deepEqual(started(run(task(), local(), { quota: { main: NOW + 1 } })), []);
    assert.deepEqual(started(run(task(), local(), { quota: { other: NOW + 1 } })), ["dev"]);
  });

  test("审核者备用模型：主模型限额或失败重试用完时自动切换，备用也失败才停单", () => {
    const withFallback = settings({
      reviewers: [
        { id: "a", model: "p1/ra", account: "p1", fallback: { model: "p2/fa", account: "p2" } },
      ],
      retries: 1,
      asks: 1,
    });

    // 1. 启动前主模型账号已在限额期，直接用备用模型启动，不挂 auto:quota
    const fromQuota = run(checking(), local(), { settings: withFallback, quota: { p1: NOW + 10 * MINUTE } });
    assert.deepEqual(fromQuota, [{
      type: "start",
      key: "issue:1/1/review/0/h1/first/a/fallback/0",
      prompt: "review",
      role: "review",
      agent: { model: "p2/fa", account: "p2" },
      reviewer: "a",
      head: "h1",
      fallbackReason: "quota",
    }]);

    // 2. 主审核会话运行中撞到限额且备用账号可用：先停主会话，不挂 auto:quota
    const primaryQuota = worked("review/0/h1/first/a/0", { kind: "crashed" }, {
      id: "ra0", role: "review", reviewer: "a", head: "h1", state: "quota", quotaUntil: NOW + 10 * MINUTE,
    });
    assert.deepEqual(
      run(checking(), local([primaryQuota]), { settings: withFallback, quota: { p1: NOW + 10 * MINUTE } }),
      [{ type: "stop", session: "ra0" }],
    );

    // 3. 备用账号也受限额限制时，不切备用，走原有 auto:quota 等待
    assert.deepEqual(
      run(checking(), local([primaryQuota]), { settings: withFallback, quota: { p1: NOW + 10 * MINUTE, p2: NOW + 10 * MINUTE } }),
      [
        { type: "label", target: "pr", add: ["auto:quota"], remove: [] },
        { type: "label", target: "issue", add: ["auto:quota"], remove: [] },
      ],
    );

    // 4. 主模型崩溃重试用完后切换到备用模型；备用模型出结论照常发布
    const primaryFailed = [
      worked("review/0/h1/first/a/0", { kind: "crashed" }, { id: "ra0", role: "review", reviewer: "a", head: "h1" }),
      worked("review/0/h1/first/a/1", { kind: "crashed" }, { id: "ra1", role: "review", reviewer: "a", head: "h1" }),
    ];
    assert.deepEqual(run(checking(), local(primaryFailed), { settings: withFallback }), [{
      type: "start",
      key: "issue:1/1/review/0/h1/first/a/fallback/0",
      prompt: "review",
      role: "review",
      agent: { model: "p2/fa", account: "p2" },
      reviewer: "a",
      head: "h1",
      fallbackReason: "failed",
    }]);
    const fallbackVerdict = worked("review/0/h1/first/a/fallback/0", { kind: "verdict", head: "h1", pass: true }, {
      id: "fa0", role: "review", reviewer: "a", head: "h1",
    });
    assert.deepEqual(run(checking(), local([...primaryFailed, fallbackVerdict]), { settings: withFallback }), [
      { type: "verdict", verdict: { reviewer: "a", head: "h1", pass: true } },
    ]);

    // 5. 备用模型也重试用完后，才判 no_verdict
    const bothFailed = [
      ...primaryFailed,
      worked("review/0/h1/first/a/fallback/0", { kind: "crashed" }, { id: "fa0", role: "review", reviewer: "a", head: "h1" }),
      worked("review/0/h1/first/a/fallback/1", { kind: "crashed" }, { id: "fa1", role: "review", reviewer: "a", head: "h1" }),
    ];
    assert.equal(stopReason(run(checking(), local(bothFailed), { settings: withFallback })), "no_verdict");

    // 6. 已经切到备用后，即使主账号额度恢复，本轮也不切回主模型
    const fallbackOnce = [
      ...primaryFailed.slice(0, 1),
      worked("review/0/h1/first/a/fallback/0", { kind: "crashed" }, { id: "fa0", role: "review", reviewer: "a", head: "h1" }),
    ];
    assert.deepEqual(run(checking(), local(fallbackOnce), { settings: withFallback }), [{
      type: "start",
      key: "issue:1/1/review/0/h1/first/a/fallback/1",
      prompt: "review",
      role: "review",
      agent: { model: "p2/fa", account: "p2" },
      reviewer: "a",
      head: "h1",
      fallbackReason: "quota",
    }]);

    // 7. retries 为 0 时，主模型 malformed 仍先按 asks 追问，追问用完仍无结论才切备用
    const zeroRetry = settings({ ...withFallback, retries: 0, asks: 1 });
    const malformed = worked("review/0/h1/first/a/0", { kind: "malformed" }, { id: "ra0", role: "review", reviewer: "a", head: "h1" });
    assert.deepEqual(run(checking(), local([malformed]), { settings: zeroRetry }), [
      { type: "send", session: "ra0", key: "issue:1/1/review/0/h1/first/a/0/ask", prompt: "verdict" },
    ]);
    const stillMalformed = session({
      id: "ra0", role: "review", reviewer: "a", head: "h1",
      turns: [
        { key: "issue:1/1/review/0/h1/first/a/0", outcome: { kind: "malformed" } },
        { key: "issue:1/1/review/0/h1/first/a/0/ask", outcome: { kind: "malformed" } },
      ],
    });
    assert.deepEqual(run(checking(), local([stillMalformed]), { settings: zeroRetry }), [{
      type: "start",
      key: "issue:1/1/review/0/h1/first/a/fallback/0",
      prompt: "review",
      role: "review",
      agent: { model: "p2/fa", account: "p2" },
      reviewer: "a",
      head: "h1",
      fallbackReason: "failed",
    }]);
  });

  test("暂停时不启动会话", () => assert.deepEqual(run(task(), local(), { paused: true }), []));

  test("单子暂停：立即停掉名下所有在跑会话且不启动新会话；恢复后续接且不计崩溃重试", () => {
    const dev = worked("dev/0/0", undefined, { state: "running" });
    assert.deepEqual(run(task(), local([dev]), { taskPaused: true }), [{ type: "stop", session: "s1", reason: "paused" }]);
    assert.deepEqual(run(task(), local(), { taskPaused: true }), []);

    // 多次被暂停打断也不消耗崩溃重试次数，并且优先续接原会话
    const pausedTwice = session({
      id: "s1",
      turns: [
        { key: "issue:1/1/dev/0/0", outcome: { kind: "paused" } },
        { key: "issue:1/1/dev/0/1", outcome: { kind: "paused" } },
      ],
    });
    assert.deepEqual(run(task(), local([pausedTwice])), [{ type: "send", session: "s1", key: "issue:1/1/dev/0/2", prompt: "dev" }]);

    // 审核中的并行会话一并停掉；被暂停打断的审核不计入 no_verdict 重试
    const ra = worked("review/0/h1/first/a/0", undefined, { id: "ra", role: "review", reviewer: "a", head: "h1", state: "running" });
    const rb = worked("review/0/h1/first/b/0", undefined, { id: "rb", role: "review", reviewer: "b", head: "h1", state: "running" });
    assert.deepEqual(run(checking(), local([ra, rb]), { taskPaused: true }), [
      { type: "stop", session: "ra", reason: "paused" },
      { type: "stop", session: "rb", reason: "paused" },
    ]);
    const raPaused = [
      reviewed("a", { kind: "paused" }, { id: "ra0" }),
      worked("review/0/h1/first/a/1", { kind: "paused" }, { id: "ra1", role: "review", reviewer: "a", head: "h1" }),
      reviewed("b", { kind: "verdict", head: "h1", pass: true }),
    ];
    const resumed = run(checking({ verdicts: [verdict("b", true)] }), local(raPaused));
    assert.deepEqual(started(resumed), ["review"]);
    assert.equal(stopReason(resumed), undefined);

    // tidy 被暂停打断后恢复，继续 tidy 而不是判 unpushed
    const tidyPaused = session({
      id: "s1",
      turns: [
        { key: "issue:1/1/dev/0/0", outcome: { kind: "finished" } },
        { key: "issue:1/1/dev/0/tidy/0", outcome: { kind: "paused" } },
      ],
    });
    assert.deepEqual(run(task(), local([tidyPaused], { clean: false, base: "ready" })), [
      { type: "send", session: "s1", key: "issue:1/1/dev/0/tidy/1", prompt: "tidy" },
    ]);
  });

  test("不归本机：只停会话，不写标签和评论", () => {
    const running = worked("dev/0/0", undefined, { state: "running" });
    assert.deepEqual(run(task({ claims: [claim({ machine: "b" })] }), local([running])), [{ type: "stop", session: "s1" }]);
  });

  test("等着转走时停下会话，不再派活", () => {
    const t = task({ issue: issue({ labels: { "auto:in-progress": 11, "auto:release": 50 } }) });
    assert.deepEqual(run(t), []);
    assert.deepEqual(run(t, local([worked("dev/0/0", undefined, { state: "running" })])), [{ type: "stop", session: "s1" }]);
  });
});

describe("结束", () => {
  const running = worked("dev/0/0", undefined, { state: "running" });

  test("Issue 在完成前关闭：停会话、清标签，然后归档", () => {
    const t = task({ issue: issue({ open: false, lastClosedAt: 30 }) });
    assert.deepEqual(run(t, local([running])), [{ type: "stop", session: "s1" }, { type: "label", target: "issue", add: [], remove: ["auto:in-progress"] }]);
    assert.deepEqual(run({ ...t, issue: issue({ open: false, lastClosedAt: 30, labels: {} }) }), [{ type: "archive" }]);
  });

  test("有没推送的代码就不归档，提醒人", () => {
    const t = done({ state: "merged", lastClosedAt: 60 }, { open: false, lastClosedAt: 61 });
    assert.deepEqual(run(t, local([], { clean: false, base: "ready" })), [{ type: "note", target: "issue", key: "not-archived", value: "1" }]);
  });

  test("合并后保留 auto:done；没合并就关闭则移除", () => {
    assert.deepEqual(run(done({ state: "merged", lastClosedAt: 60 }), { sessions: [] }), []);
    assert.deepEqual(run(done({ state: "closed", lastClosedAt: 60 }), { sessions: [] }), [
      { type: "label", target: "pr", add: [], remove: ["auto:ready"] },
      { type: "label", target: "issue", add: [], remove: ["auto:done"] },
    ]);
  });

  test("完成后只关 Issue，不影响等待合并的 PR", () => assert.equal(stageOf(done({}, { open: false, lastClosedAt: 60 })), "done"));
});

test("核心模块只引用彼此，不碰 Paseo、GitHub、GitLab", () => {
  for (const file of ["model.ts", "journal.ts", "ownership.ts", "flow.ts", "scheduler.ts"]) {
    const imports = [...readFileSync(`server/${file}`, "utf8").matchAll(/from "([^"]+)"/g)].map((m) => m[1]!);
    for (const path of imports) assert.match(path, /^\.\/(model|journal|ownership|flow|scheduler)\.ts$/, `${file} 引用了 ${path}`);
  }
});
