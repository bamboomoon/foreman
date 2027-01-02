import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { visible, duration, timeText, trialText } from "../shared/format.ts";
import { cardOf, commandsOf, labelChange } from "../server/board.ts";
import { lastWriter } from "../server/flow.ts";
import { QUOTA_RESUME_BUFFER, type JournalEntry, type Local, type PullRequest, type Session, type Task } from "../server/model.ts";
import { settings } from "./world.ts";

const NOW = 10_000_000;
const claim = { id: 1, machine: "m", name: "一号机", round: 1, fresh: true, since: 100, at: 200 };
const task = (over: Partial<Task> = {}, journal: JournalEntry[] = []): Task => ({
  ref: "issue:7", project: "o/r", issue: { open: true, labels: { "auto:in-progress": 200 }, dependencies: [], hasOpenChildren: false },
  claims: [claim], notes: {}, ...over, journal: journal.map((e) => ({ ...e, round: 1 })),
});
const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 9, state: "open", draft: false, head: "h", headAt: 300, stacked: false, labels: { "auto:pr": 300 }, ci: "passed", mergeable: "clean", verdicts: [], feedback: [], ...over,
});
const adopted: JournalEntry = { type: "adopted" };
const card = (t: Task, local: Local = { sessions: [] }, o: { machine?: string; dryRun?: boolean; paused?: boolean; draining?: "machine" | "project"; taskPaused?: boolean } = {}) =>
  cardOf(
    {
      project: { repo: "o/r", settings: settings(), dryRun: o.dryRun ?? false },
      snapshot: { task: t, title: "标题", url: "issue", prUrl: "pr", branch: "b", upstream: [] },
      observed: { local, quota: {}, view: { workspaceId: "w", sessions: Object.fromEntries(local.sessions.map((s) => [s.id, { title: s.id, model: "a/m" }])) } },
    },
    {
      machine: o.machine ?? "m",
      now: NOW,
      paused: o.paused ?? false,
      ...(o.draining !== undefined && { draining: o.draining }),
      ...(o.taskPaused !== undefined && { taskPaused: o.taskPaused }),
    },
  );
const at = (t: Task, local?: Local) => { const c = card(t, local); return c && [c.column, c.step]; };
const queued = (dependencies: Extract<Task["issue"], object>["dependencies"], hasOpenChildren = false) =>
  task({ claims: [], issue: { open: true, labels: { "auto:queued": 50 }, dependencies, hasOpenChildren } });
const dep = (number: number, over = {}) => ({ number, open: true, notPlanned: false, doneLabel: false, claimed: true, pr: "none" as const, ...over });

describe("卡片放在哪一列", () => {
  it("排队时写明在等什么", () => {
    assert.deepEqual(at(queued([])), ["queued", "等名额"]);
    assert.deepEqual(at(queued([dep(1), dep(2, { doneLabel: true }), dep(3)])), ["queued", "等 #1、#3 做完"]);
    assert.deepEqual(at(queued([], true)), ["queued", "等子单都关闭"]);
    assert.deepEqual(at(queued("unreadable")), ["queued", "依赖写法读不出来"]);
  });
  it("没打标签的、停手的、已经结束的都不显示", () => {
    assert.equal(at(task({ claims: [], issue: { ...task().issue!, labels: {} } })), undefined);
    assert.equal(at(task({ pr: pr({ labels: {} }) }, [adopted])), undefined);
    assert.equal(at(task({ pr: pr({ state: "merged", lastClosedAt: 900 }) }, [adopted])), undefined);
  });
  it("进行中写明做到哪一步", () => {
    assert.deepEqual(at(task()), ["working", "开发"]);
    assert.deepEqual(at(task({ pr: pr({ ci: "pending" }) }, [adopted])), ["working", "等 CI"]);
    assert.deepEqual(at(task({ pr: pr() }, [adopted])), ["working", "审核 0/2"]);
    assert.deepEqual(at(task({ pr: pr({ verdicts: [{ reviewer: "a", head: "h", pass: true }, { reviewer: "b", head: "旧的", pass: true }] }) }, [adopted])), ["working", "审核 1/2"]);
    const rework: JournalEntry = { type: "rework", cause: "ci", head: "h", feedback: [] };
    assert.deepEqual(at(task({ pr: pr() }, [adopted, rework])), ["working", "修 CI"]);
    const rejected: JournalEntry = { type: "rework", cause: "review", head: "h", feedback: [] };
    const verdicts = [{ reviewer: "a", head: "h", pass: true }, { reviewer: "b", head: "h", pass: false }];
    assert.deepEqual(at(task({ pr: pr({ verdicts }) }, [adopted, rejected, rework, rejected])), ["working", "返工第 2 次：b 审核不过"]);
  });
  it("停下时写明原因和要做的事", () => {
    const c = card(task({}, [{ type: "stop", reason: "needs_answer" }]))!;
    assert.deepEqual([c.column, c.todo], ["attention", "评论说明怎么定"]);
  });
  it("完成后只提示变化", () => {
    const done = task({
      pr: pr({ stacked: true, mergeable: "conflict", head: "h2", feedback: ["c1"], labels: { "auto:pr": 300, "auto:ready": 800 } }),
      issue: { open: true, labels: { "auto:done": 800 }, dependencies: [dep(3, { doneLabel: true, pr: "open" }), dep(4, { pr: "merged" })], hasOpenChildren: false },
    }, [adopted, { type: "done", head: "h" }, { type: "handed-over" }]);
    const c = card(done)!;
    assert.deepEqual([c.column, c.since, c.until], ["done", 200, 800]);
    assert.deepEqual(c.hints, ["有冲突", "完成后有新提交", "有新评论", "先合并 #3 的 PR"]);
  });
  it("不接新单模式只在排队卡片显示提示（区分本机与项目流程），进行中卡片不标已暂停", () => {
    const qMachine = card(queued([]), undefined, { draining: "machine" })!;
    assert.deepEqual(qMachine.hints, ["本机已暂停（不接新单）"]);
    const qProject = card(queued([]), undefined, { draining: "project" })!;
    assert.deepEqual(qProject.hints, ["流程已暂停（不接新单）"]);
    const resumeQueued = task(
      { pr: pr({ labels: { "auto:pr": 1, "auto:ready": 2, "auto:resume": 900 } }) },
      [adopted, { type: "done", head: "h" }, { type: "handed-over" }],
    );
    assert.deepEqual(card(resumeQueued, undefined, { draining: "machine" })!.hints, ["本机已暂停（不接新单）"]);
    assert.deepEqual(card(resumeQueued, undefined, { draining: "project" })!.hints, ["流程已暂停（不接新单）"]);
    assert.deepEqual(card(resumeQueued, undefined, { paused: true })!.hints, ["已暂停"]);
    assert.deepEqual(card(task(), undefined, { draining: "machine" })!.hints, []);
    assert.deepEqual(card(task(), undefined, { draining: "project" })!.hints, []);
    assert.deepEqual(card(task(), undefined, { draining: "machine", taskPaused: true })!.hints, ["已暂停"]);
    assert.deepEqual(card(task(), undefined, { draining: "project", taskPaused: true })!.hints, ["已暂停"]);
  });
});

describe("卡片上的机器和会话", () => {
  const session = (id: string, over: Partial<Session> = {}): Session => ({ id, role: "writer", state: "ended", startedAt: 1, lastActivityAt: 1, turns: [], ...over });
  it("别的机器的单显示机器名，不能打开工作区", () => {
    const c = card(task(), { sessions: [] }, { machine: "别的" })!;
    assert.deepEqual([c.machine, c.workspaceId], [{ name: "一号机", mine: false }, undefined]);
  });
  it("返工回到最近改代码的会话，人可以改选；之后又有人动过别的会话就跟着走", () => {
    const [a, b] = [session("a", { lastActivityAt: 10 }), session("b", { lastActivityAt: 20 })];
    assert.equal(lastWriter([a, b])!.id, "b");
    const chosen = { ...a, chosenAt: 30 };
    assert.equal(lastWriter([chosen, b])!.id, "a");
    assert.equal(lastWriter([chosen, { ...b, lastActivityAt: 40 }])!.id, "b");
    assert.deepEqual(card(task(), { sessions: [chosen, b, session("r", { role: "review" })] })!.writers.map((w) => [w.id, w.current]), [["a", true], ["b", false]]);
  });
  it("额度用完时标记 quota，并在对应进度会话上展示预计自动续跑时间与续跑标记", () => {
    const quotaUntil = NOW + 30 * 60_000;
    const expected = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(quotaUntil + QUOTA_RESUME_BUFFER);
    const t = task({ issue: { open: true, labels: { "auto:in-progress": 200, "auto:quota": 210 }, dependencies: [], hasOpenChildren: false } });
    const q = session("s1", { state: "quota", quotaUntil, turns: [{ key: "issue:7/1/dev/0/0" }] });
    const c = card(t, { sessions: [q] })!;
    assert.equal(c.quota, true);
    assert.deepEqual(c.hints, [`模型额度用完，预计 ${expected} 自动续跑`]);
    const quotaEvent = c.events.find((e) => e.session === "s1");
    assert.equal(quotaEvent?.quotaResume, true);
    assert.equal(quotaEvent?.title, "开发（额度用完）");
    assert.match(quotaEvent?.text ?? "", new RegExp(`预计 ${expected} 自动续跑`));
    // 单子暂停时不显示续跑标记
    const paused = card(t, { sessions: [q] }, { taskPaused: true })!;
    assert.equal(paused.events.find((e) => e.session === "s1")?.quotaResume, undefined);
    // 别的机器的单子不给本机续跑标记，也不展示本机预计时间
    const other = card(t, { sessions: [] }, { machine: "别的" })!;
    assert.equal(other.quota, undefined);
    assert.deepEqual(other.hints, ["模型额度用完，等会话继续"]);
  });
});

describe("卡片上的按钮", () => {
  const press = (t: Task, command: "continue" | "stop" | "unqueue" | "release") => {
    assert.ok(commandsOf(t).includes(command), command);
    return labelChange(t, command);
  };
  const stop: JournalEntry = { type: "stop", reason: "needs_answer" };
  it("继续：没有 PR 打在 Issue 上，有 PR 打在 PR 上；已经打了就不再给", () => {
    assert.deepEqual(press(task({}, [stop]), "continue"), { target: "issue", add: ["auto:queued"], remove: [] });
    assert.deepEqual(press(task({ pr: pr() }, [adopted, stop]), "continue"), { target: "pr", add: ["auto:resume"], remove: [] });
    assert.ok(!commandsOf(task({ pr: pr({ labels: { "auto:pr": 1, "auto:resume": 500 } }) }, [adopted, stop])).includes("continue"));
  });
  it("停手去掉 auto:pr；没有 PR 的只能关单", () => {
    assert.deepEqual(press(task({ pr: pr() }, [adopted]), "stop"), { target: "pr", add: [], remove: ["auto:pr"] });
    assert.deepEqual(commandsOf(task()), ["release", "close"]);
  });
  it("换机器：有 Issue 打在 Issue 上，没有才打在 PR 上", () => {
    assert.equal(press(task({ pr: pr() }, [adopted]), "release").target, "issue");
    const { issue: _, ...alone } = task({ ref: "pr:9", pr: pr({ labels: { "auto:pr": 50 } }) }, [adopted]);
    assert.equal(press(alone, "release").target, "pr");
  });
  it("取消排队去掉的是让它排队的那个标签", () => {
    assert.deepEqual(press(queued([]), "unqueue"), { target: "issue", add: [], remove: ["auto:queued"] });
    const done = task({ pr: pr({ labels: { "auto:pr": 1, "auto:ready": 2, "auto:resume": 900 } }) }, [adopted, { type: "done", head: "h" }, { type: "handed-over" }]);
    assert.deepEqual(at(done), ["queued", "等名额，继续处理"]);
    assert.deepEqual(press(done, "unqueue").remove, ["auto:resume"]);
    const { issue: _, ...alone } = task({ ref: "pr:9", claims: [], pr: pr() });
    assert.deepEqual(press(alone, "unqueue").remove, ["auto:pr"]);
  });
  it("试跑结果：还没读、读到了、没读成功", () => {
    const cards = [card(queued([]))!];
    assert.equal(trialText({}, [], NOW).text, "正在读…");
    assert.match(trialText({ readAt: NOW }, cards, NOW).text, /^今天 .+ 读到 1 张没做完的单，什么都没改$/);
    assert.match(trialText({ readAt: NOW, error: "没登录" }, cards, NOW).text, /^没读成功：没登录。上次 今天/);
  });
  it("只读试跑的项目没有按钮", () => assert.deepEqual(card(task(), undefined, { dryRun: true })!.commands, []));
});

describe("面板的显示", () => {
  const MINUTE = 60_000;
  it("时间", () => {
    assert.deepEqual([0, 5, 60, 90, 3000].map((m) => duration(m * MINUTE)), ["不到 1 分钟", "5 分钟", "1 小时", "1 小时 30 分", "2 天"]);
    assert.equal(timeText({ column: "done", since: 0, until: 30 * MINUTE }, 90 * MINUTE), "用了 30 分钟，1 小时前完成");
  });
  it("默认只看 7 天内完成的；按机器筛选时留着没人接的单；默认不把已跳过单混进主列表", () => {
    const now = 30 * 24 * 60 * MINUTE;
    const old = { ...card(task())!, column: "done" as const, until: 1 };
    const waiting = card(queued([]))!;
    const mine = card(task())!;
    const skipped = { ...card(queued([]))!, ref: "issue:99", column: "skipped" as const };
    const none = { repo: "", machine: "", allDone: false };
    assert.equal(visible([old], none, now).length, 0);
    assert.equal(visible([old], { ...none, allDone: true }, now).length, 1);
    assert.deepEqual(visible([mine, waiting, skipped], { ...none, machine: "二号机" }, now), [waiting]);
    assert.deepEqual(visible([waiting, skipped], { ...none, includeSkipped: true }, now).map((c) => c.ref), ["issue:7", "issue:99"]);
  });

  it("Bug 分诊卡片：分诊中、待拍板、已跳过与自动放行排队", () => {
    const triaging = task({ claims: [], issue: { open: true, labels: { "auto:bug-triaging": 500 }, dependencies: [], hasOpenChildren: false } });
    assert.deepEqual(at(triaging), ["working", "Bug 自动分诊中"]);

    const pending = task({
      claims: [],
      issue: { open: true, labels: { "auto:bug-pending": 600, "auto:bug-triaged": 600, "auto:qa": 450 }, dependencies: [], hasOpenChildren: false },
      triage: [{ decision: "ask", severity: "p2", triggerAt: 500, at: 600, machine: "m", report: "设计稿偏差" }],
    });
    const pc = card(pending)!;
    assert.equal(pc.column, "attention");
    assert.match(pc.step, /待分诊拍板.*P2/);
    assert.deepEqual(pc.commands, ["approve", "skip", "retriage", "close"]);
    assert.deepEqual(labelChange(pending, "approve"), { target: "issue", add: ["auto:queued"], remove: ["auto:bug-pending", "auto:bug-skipped", "auto:bug-triaging"] });
    assert.deepEqual(labelChange(pending, "skip"), { target: "issue", add: ["auto:bug-skipped"], remove: ["auto:bug-pending", "auto:bug-triaging"] });

    assert.deepEqual(labelChange(pending, "retriage"), { target: "issue", add: [], remove: ["auto:bug-triaging", "auto:bug-triaged", "auto:bug-pending", "auto:bug-skipped"] });

    const skipped = task({
      claims: [],
      issue: { open: true, labels: { "auto:bug-skipped": 700 }, dependencies: [], hasOpenChildren: false },
      triage: [{ decision: "skip", severity: "low", triggerAt: 500, at: 700, machine: "m", report: "极端操作" }],
    });
    const sc = card(skipped)!;
    assert.equal(sc.column, "skipped");
    assert.deepEqual(sc.commands, ["approve", "retriage"]);

    const autoP0 = task({
      ref: "issue:8",
      claims: [],
      issue: { open: true, labels: { "auto:queued": 810, "auto:qa": 700 }, dependencies: [], hasOpenChildren: false },
      triage: [{ decision: "queue", severity: "p0", triggerAt: 700, at: 800, autoQueued: true, machine: "m", report: "主干启动崩溃" }],
    });
    const autoP0Card = card(autoP0)!;
    assert.deepEqual([autoP0Card.column, autoP0Card.step, autoP0Card.queueRank], ["queued", "自动放行 P0 · 等名额", 2]);
    assert.deepEqual(autoP0Card.bug, { severity: "p0", auto: true });
    assert.equal(autoP0Card.triage?.report, "主干启动崩溃");

    const manualBug = task({
      ref: "issue:9",
      claims: [],
      issue: { open: true, labels: { "auto:queued": 805, "auto:bug": 700 }, dependencies: [], hasOpenChildren: false },
      triage: [{ decision: "ask", severity: "p2", triggerAt: 700, at: 750, autoQueued: false, machine: "m", report: "设计稿对齐偏差" }],
    });
    const manualBugCard = card(manualBug)!;
    assert.deepEqual(manualBugCard.bug, { severity: "p2" });
    assert.equal(manualBugCard.queueRank, 3);

    const autoP1 = task({
      ref: "issue:10",
      claims: [],
      issue: { open: true, labels: { "auto:queued": 790 }, dependencies: [], hasOpenChildren: false },
      triage: [{ decision: "queue", severity: "p1", triggerAt: 700, at: 780, autoQueued: true, machine: "m" }],
    });
    const normalTask = task({
      ref: "issue:11",
      claims: [],
      issue: { open: true, labels: { "auto:queued": 800 }, dependencies: [], hasOpenChildren: false },
    });
    assert.equal(card(normalTask)!.bug, undefined);
    // 排队列表排序与真实调度优先级一致（即使与其他列卡片混排也不受非传递比较影响）
    const workingMiddle = card(task({ ref: "issue:20", claims: [{ id: 1, machine: "m", round: 1, fresh: true, since: 802, at: 802 }] }))!;
    const sorted = visible([card(autoP1)!, card(normalTask)!, workingMiddle, manualBugCard, autoP0Card], { repo: "", machine: "", allDone: false }, NOW);
    assert.deepEqual(sorted.filter((c) => c.column === "queued").map((c) => c.ref), ["issue:8", "issue:11", "issue:9", "issue:10"]);
  });
});

describe("四道工序和过程", () => {
  const states = (t: Task) => card(t)!.stages.map((s) => s.state).join(" ");
  const stop = (reason: Extract<JournalEntry, { type: "stop" }>["reason"]): JournalEntry => ({ type: "stop", reason });
  it("做到哪道工序，前面的算做完，停下时标在停的那道", () => {
    assert.equal(states(queued([])), "todo todo todo todo");
    assert.equal(states(task()), "now todo todo todo");
    assert.equal(states(task({ pr: pr({ ci: "pending" }) }, [adopted])), "done now todo todo");
    assert.equal(states(task({ pr: pr() }, [adopted])), "done done now todo");
    assert.equal(states(task({}, [stop("needs_answer")])), "stopped todo todo todo");
    assert.equal(states(task({ pr: pr() }, [adopted, stop("ci_missing")])), "done stopped todo todo");
    assert.equal(states(task({ pr: pr() }, [adopted, stop("needs_answer")])), "done done stopped todo");
    assert.equal(states(task({ pr: pr({ labels: { "auto:pr": 1, "auto:ready": 800 } }) }, [adopted, { type: "done", head: "h" }, { type: "handed-over" }])), "done done done now");
  });
  it("本机的会话带时间和回复，新的在前", () => {
    const local: Local = { sessions: [
      { id: "dev", role: "writer", state: "ended", startedAt: 300, lastActivityAt: 400, turns: [{ key: "issue:7/1/dev/0/0", outcome: { kind: "finished" }, report: "做好了" }] },
      { id: "rev", role: "review", reviewer: "a", state: "ended", startedAt: 500, lastActivityAt: 600, turns: [{ key: "issue:7/1/review/0/h/first/a/0", outcome: { kind: "verdict", pass: false, head: "h" }, report: "有漏洞" }] },
    ] };
    const { events } = card(task({ pr: pr({ verdicts: [{ reviewer: "a", head: "h", pass: false }] }) }, [adopted]), local)!;
    assert.deepEqual(events.map((e) => [e.kind, e.title, e.at, e.report, e.session]), [
      ["reject", "a 审核不通过", 500, "有漏洞", "rev"], ["work", "开发", 300, "做好了", "dev"], ["claim", "开始处理", 200, undefined, undefined],
    ]);
  });
  it("别的机器做的，从结论和进度记录补上，没有时间", () => {
    const rejected: JournalEntry = { type: "rework", cause: "review", head: "h1", feedback: [] };
    const verdicts = [{ reviewer: "a", head: "h1", pass: false }, { reviewer: "a", head: "h2", pass: true }];
    const { events } = card(task({ pr: pr({ head: "h2", verdicts }) }, [adopted, rejected]))!;
    assert.deepEqual(events.map((e) => e.kind), ["pass", "work", "reject", "claim"]);
    assert.ok(events.slice(0, 3).every((e) => e.at === undefined));
  });
  it("备用模型审核会在过程里标明原因", () => {
    const t = task({ pr: pr({ head: "h1" }) }, [adopted]);
    const keyQuota = "issue:7/1/review/0/h1/first/a/fallback/0";
    const keyFailed = "issue:7/1/review/0/h1/first/b/fallback/0";
    const s1: Session = { id: "s1", role: "review", reviewer: "a", head: "h1", state: "running", startedAt: 1, lastActivityAt: 1, turns: [{ key: keyQuota }] };
    const s2: Session = { id: "s2", role: "review", reviewer: "b", head: "h1", state: "ended", startedAt: 1, lastActivityAt: 1, turns: [{ key: keyFailed, outcome: { kind: "verdict", head: "h1", pass: true } }] };
    const c = cardOf(
      {
        project: { repo: "o/r", settings: settings(), dryRun: false },
        snapshot: { task: t, title: "标题", url: "issue", prUrl: "pr", branch: "b", upstream: [] },
        observed: {
          local: { sessions: [s1, s2] },
          quota: {},
          view: {
            workspaceId: "w",
            sessions: {
              s1: { title: "s1", model: "p2/fa", turns: { [keyQuota]: { at: NOW - 10, fallback: "quota" } } },
              s2: { title: "s2", model: "p2/fb", turns: { [keyFailed]: { at: NOW - 20, endedAt: NOW - 5, fallback: "failed" } } },
            },
          },
        },
      },
      { machine: "m", now: NOW, paused: false },
    )!;
    const e1 = c.events.find((e) => e.session === "s1")!;
    const e2 = c.events.find((e) => e.session === "s2")!;
    assert.equal(e1.title, "a 审核（备用）中");
    assert.equal(e1.text, "主模型额度用完，自动切换 · p2/fa");
    assert.equal(e2.title, "b 审核（备用）通过");
    assert.equal(e2.text, "主模型执行失败，自动切换 · p2/fb");
  });
});
