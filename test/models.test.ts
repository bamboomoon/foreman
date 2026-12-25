import assert from "node:assert/strict";
import { test } from "node:test";
import { whenText } from "../shared/format.ts";
import { chooseModel, providersOf, split } from "../shared/models.ts";

const [anti, pi, off, late, empty] = providersOf({ entries: [
  { provider: "antigravity", label: "Antigravity", status: "ready", enabled: true,
    models: [{ id: "a", label: "A" }, { id: "b", label: "B", isDefault: true, thinkingOptions: [{ id: "high", label: "High" }] }],
    modes: [{ id: "plan", label: "Plan" }, { id: "full", label: "Full", isUnattended: true }] },
  { provider: "pi", status: "ready", enabled: true, models: [{ id: "google/x", label: "X" }] },
  { provider: "off", status: "ready", enabled: false, models: [{ id: "x", label: "X" }] },
  { provider: "late", status: "loading", enabled: true },
  { provider: "empty", status: "ready", enabled: true, models: [] },
] });

test("提供方的状态", () => assert.deepEqual([anti, pi, off, late, empty].map((p) => p!.state), ["ready", "ready", "unusable", "loading", "unusable"]));

test("模型名里有斜杠也能拆开", () => assert.deepEqual(split("pi/google/x"), { provider: "pi", model: "google/x" }));

test("换到别的提供方时去掉用不了的档位，权限选不用确认的", () => {
  assert.deepEqual(chooseModel(anti!, "b", { model: "pi/google/x" }), { model: "antigravity/b", mode: "full" });
  assert.deepEqual(chooseModel(pi!, "google/x", { model: "antigravity/b", thinking: "high", mode: "full" }), { model: "pi/google/x" });
});

test("换模型时能用的档位和模式留着", () => {
  assert.deepEqual(chooseModel(anti!, "b", { model: "antigravity/a", thinking: "high", mode: "plan" }), { model: "antigravity/b", thinking: "high", mode: "plan" });
  assert.deepEqual(chooseModel(anti!, "a", { model: "antigravity/b", thinking: "high", mode: "plan" }), { model: "antigravity/a", mode: "plan" });
});

test("定时任务的时间写成今天、明天、昨天或日期", () => {
  const now = new Date(2026, 11, 31, 23, 0).getTime();
  assert.equal(whenText(new Date(2026, 11, 31, 3, 0).getTime(), now), "今天 03:00");
  assert.equal(whenText(new Date(2027, 0, 1, 3, 0).getTime(), now), "明天 03:00");
  assert.equal(whenText(new Date(2026, 11, 30, 3, 0).getTime(), now), "昨天 03:00");
  assert.equal(whenText(new Date(2027, 0, 4, 0, 5).getTime(), now), "1月4日 00:05");
});
