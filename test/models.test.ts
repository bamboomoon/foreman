import assert from "node:assert/strict";
import { test } from "node:test";
import { rowsText, whenText } from "../shared/format.ts";
import { chooseModel, chooseProvider, providersOf, split } from "../shared/models.ts";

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

test("界面拿到的压缩列表也能读", () => {
  const thinkingSets = [{ options: [{ id: "low", label: "Low" }] }, { options: [{ id: "high", label: "High" }] }];
  const [p] = providersOf({ entries: [], compactSnapshot: { thinkingSets, entries: [{ provider: "x", status: "ready", enabled: true, models: [{ id: "a", label: "A", thinkingSet: 1 }, { id: "b", label: "B" }] }] } });
  assert.equal(p!.state, "ready");
  assert.deepEqual(p!.models.map((m) => m.thinking.map((t) => t.value)), [["high"], []]);
});

test("模型名里有斜杠也能拆开", () => assert.deepEqual(split("pi/google/x"), { provider: "pi", model: "google/x" }));

test("换提供方用它的默认模型和不用确认的模式", () => {
  assert.deepEqual(chooseProvider(anti!, { model: "pi/google/x" }), { model: "antigravity/b", mode: "full" });
  assert.deepEqual(chooseProvider(pi!, { model: "antigravity/b", thinking: "high", mode: "full" }), { model: "pi/google/x" });
});

test("换模型时能用的档位和模式留着", () => {
  assert.deepEqual(chooseModel(anti!, "b", { model: "antigravity/a", thinking: "high", mode: "plan" }), { model: "antigravity/b", thinking: "high", mode: "plan" });
  assert.deepEqual(chooseModel(anti!, "a", { model: "antigravity/b", thinking: "high", mode: "plan" }), { model: "antigravity/a", mode: "plan" });
});

test("返工表概括成一句", () => {
  const fresh = { session: "new" as const, agent: { model: "pi/google/x" } };
  assert.equal(rowsText([{ session: "original" }, { session: "original" }, fresh]), "第 1–2 次回原会话，第 3 次开新会话（google/x）");
  assert.equal(rowsText([{ ...fresh, agent: { ...fresh.agent, thinking: "xhigh" } }, fresh]), "第 1 次开新会话（google/x xhigh），第 2 次开新会话（google/x）");
});

test("定时任务的时间写成今天、明天、昨天或日期", () => {
  const now = new Date(2026, 11, 31, 23, 0).getTime();
  assert.equal(whenText(new Date(2026, 11, 31, 3, 0).getTime(), now), "今天 03:00");
  assert.equal(whenText(new Date(2027, 0, 1, 3, 0).getTime(), now), "明天 03:00");
  assert.equal(whenText(new Date(2026, 11, 30, 3, 0).getTime(), now), "昨天 03:00");
  assert.equal(whenText(new Date(2027, 0, 4, 0, 5).getTime(), now), "1月4日 00:05");
});
