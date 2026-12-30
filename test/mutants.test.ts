import assert from "node:assert/strict";
import { test } from "node:test";
import { stageOf } from "../server/flow.ts";
import type { Task } from "../server/model.ts";
import { VARIANTS } from "./simulate.ts";
import { core, explore, type Core } from "./world.ts";

// ---- 检验模拟器本身：改坏任何一条规则，都必须被发现 ----

const facts = (change: (task: Task, machine: string) => void): Core => ({
  ...core,
  decide: (task, local, ctx) => {
    const copy = structuredClone(task);
    change(copy, ctx.machine);
    return core.decide(copy, local, ctx);
  },
});

const MUTANTS: Record<string, Core> = {
  不核对归属: facts((t, me) => t.claims.forEach((c) => (c.machine = me))),
  多给一个名额: { ...core, plan: (tasks, me, limits) => core.plan(tasks, me, { ...limits, total: limits.total! + 1 }) },
  停下就让出名额: {
    ...core,
    plan: (tasks, me, limits) => core.plan(tasks.filter((t) => !["blocked", "failed"].includes(stageOf(t))), me, limits),
  },
  不看CI: facts((t) => t.pr && (t.pr.ci = "passed")),
  审核不过也算过: facts((t) => t.pr?.verdicts.forEach((v) => (v.pass = true))),
  忘记返工记录: facts((t) => (t.journal = t.journal.filter((e) => e.type !== "rework" && e.type !== "rework-end"))),
  忘记已经交给人: facts((t) => (t.journal = t.journal.filter((e) => e.type !== "done" && e.type !== "handed-over"))),
  不看自动处理标签: facts((t) => t.pr && (t.pr.labels["auto:pr"] ??= 1)),
  看不到正在跑的会话: {
    ...core,
    decide: (task, local, ctx) => core.decide(task, { ...local, sessions: local.sessions.filter((s) => s.state !== "running") }, ctx),
  },
  转走后不停会话: {
    ...core,
    decide: (task, local, ctx) => core.decide(task, local, ctx).filter((a) => a.type !== "stop"),
  },
  前置没合并就改目标: facts((t) => {
    const deps = t.issue?.dependencies;
    if (Array.isArray(deps)) for (const d of deps) d.pr = "merged";
  }),
  归档不看有没有没推送的: {
    ...core,
    decide: (task, { sessions, workspace }, ctx) =>
      core.decide(task, { sessions, ...(workspace && { workspace: { ...workspace, clean: true } }) }, ctx),
  },
  不改标签: { ...core, decide: (task, local, ctx) => core.decide(task, local, ctx).filter((a) => a.type !== "label") },
  草稿也审核: facts((t) => t.pr && (t.pr.draft = false)),
  不数CI和冲突: { ...core, decide: (task, local, ctx) => core.decide(task, local, { ...ctx, settings: { ...ctx.settings, fixAttempts: Infinity } }) },
  返工表用完不停: {
    ...core,
    decide: (task, local, ctx) => {
      const { rework } = ctx.settings;
      return core.decide(task, local, { ...ctx, settings: { ...ctx.settings, rework: { ...rework, rows: [...rework.rows, ...rework.rows] } } });
    },
  },
  别的原因也换会话: { ...core, decide: (task, local, ctx) => core.decide(task, { ...local, sessions: local.sessions.filter((s) => s.role !== "writer" || s.state === "running") }, ctx) },
  不理会继续: facts((t) => t.pr && delete t.pr.labels["auto:resume"]),
  单子暂停不停会话: { ...core, decide: (task, local, ctx) => core.decide(task, local, { ...ctx, taskPaused: false }) },
  限额到点不续跑: { ...core, decide: (task, local, ctx) => core.decide(task, local, ctx).filter((a) => a.type !== "resume") },
  限额没到点就续跑: {
    ...core,
    decide: (task, local, ctx) =>
      core.decide(task, { ...local, sessions: local.sessions.map((s) => (s.state === "quota" ? { ...s, quotaUntil: 0 } : s)) }, ctx),
  },
  追问不限次数: {
    ...core,
    decide: (task, local, ctx) => core.decide(task, local, { ...ctx, settings: { ...ctx.settings, asks: Infinity } }),
  },
  不接新单时仍认领: {
    ...core,
    plan: (tasks, me, limits) => core.plan(tasks, me, { ...limits, paused: false }),
  },
  不按Bug分诊优先级排队: {
    ...core,
    plan: (tasks, me, limits) => core.plan(tasks.map((t) => ({ ...t, triage: undefined })), me, limits),
  },
  CI没绿也算已解决: facts((t) => {
    const last = t.journal.at(-1);
    if (t.pr && last?.type === "rework" && last.cause === "ci") t.pr.ci = "passed";
  }),
  开发没给finished就放行: {
    ...core,
    decide: (task, local, ctx) => {
      if (!task.pr || stageOf(task) !== "developing") return core.decide(task, local, ctx);
      return core.decide(
        task,
        {
          ...local,
          sessions: local.sessions.map((s) => ({
            ...s,
            turns: s.turns.map((t) =>
              t.key.includes("/dev/") && !t.key.includes("/tidy/") && (t.outcome?.kind === "malformed" || t.outcome?.kind === "crashed")
                ? { ...t, outcome: { kind: "finished" as const } }
                : t,
            ),
          })),
        },
        ctx,
      );
    },
  },
  返工有新提交没给finished就放行: {
    ...core,
    decide: (task, local, ctx) => {
      const last = task.journal.at(-1);
      if (!task.pr || last?.type !== "rework" || task.pr.head === last.head) return core.decide(task, local, ctx);
      return core.decide(
        task,
        {
          ...local,
          sessions: local.sessions.map((s) => ({
            ...s,
            turns: s.turns.map((t) =>
              t.key.includes("/rework/") && !t.key.includes("/tidy/") && (t.outcome?.kind === "malformed" || t.outcome?.kind === "crashed")
                ? { ...t, outcome: { kind: "finished" as const } }
                : t,
            ),
          })),
        },
        ctx,
      );
    },
  },
};

/** 次数上限很低时才容易走到 */
const LOW_LIMITS = new Set(["不数CI和冲突", "返工表用完不停", "追问不限次数"]);

for (const [name, mutant] of Object.entries(MUTANTS)) {
  test(`改坏规则必须被发现：${name}`, () => {
    for (let seed = 0; seed < 200; seed++) {
      try {
        explore({ seed, machines: 1 + (seed % 3), steps: 400, core: mutant, ...(LOW_LIMITS.has(name) && { settings: VARIANTS.次数上限很低 }) });
      } catch (error) {
        assert.ok(error instanceof assert.AssertionError, `不是被规则查出来的：${error}`);
        return;
      }
    }
    assert.fail("200 个种子都没发现");
  });
}
