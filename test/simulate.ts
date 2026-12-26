/** 随机模拟的入口，由 simulation-*.test.ts 分组调用，这样 node --test 会并行跑 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { explore, settings, type World } from "./world.ts";

// SEED_FROM、SEEDS 可以换一段种子或多跑一些；失败信息里有种子，单独重跑结果相同
const FROM = Number(process.env["SEED_FROM"] ?? 0);
const SEEDS = Number(process.env["SEEDS"] ?? 300);
const STEPS = 400;

const base = settings();
export const VARIANTS = {
  全部开启: base,
  审核依次进行: settings({ reviewInParallel: false }),
  不要求CI: settings({ requireCi: false }),
  关掉返工: settings({ rework: { ...base.rework, enabled: false } }),
  关掉审核: settings({ reviewers: [] }),
  审核返工都关: settings({ reviewers: [], rework: { ...base.rework, enabled: false } }),
  冲突不自动处理: settings({ fixConflicts: false }),
  次数上限很低: settings({ rework: { ...base.rework, rows: base.rework.rows.slice(-1) }, fixAttempts: 1, asks: 1 }),
};

function run(seed: number, over: Partial<Parameters<typeof explore>[0]> = {}): World {
  try {
    return explore({ seed, machines: 1 + (seed % 3), steps: STEPS, ...over });
  } catch (error) {
    if (error instanceof Error) error.message = `种子 ${seed}：${error.message}`;
    throw error;
  }
}

export function simulate(names: (keyof typeof VARIANTS)[]): void {
  for (const name of names) test(`随机模拟：${name}`, () => {
    const seen = new Set<string>();
    for (let seed = FROM; seed < FROM + SEEDS; seed++) for (const k of run(seed, { settings: VARIANTS[name] }).seen.keys()) seen.add(k);
    // 确认这些情况真的发生过，不是空跑
    for (const k of ["takeover", "crash", "offline", "db-loss", "off", "continue", "redo", "quota", "retarget", "handed-over"]) {
      assert.ok(seen.has(k) || SEEDS < 100, `模拟里从没出现 ${k}`);
    }
  });
}

export function simulateSingleSlot(): void {
  test("随机模拟：只有一个名额", () => {
    for (let seed = FROM; seed < FROM + SEEDS; seed++) run(seed, { limits: { total: 1, perProject: {} } });
  });
}
