import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { quotaResetAt } from "../server/sessions/quota.ts";
import { lastJson, readTranscript, type Entry, type Transcript } from "../server/sessions/transcript.ts";

const AT = Date.parse("2026-12-24T05:00:00Z");
const HOUR = 3_600_000;

describe("额度提示", () => {
  const cases: [string, number | undefined][] = [
    ["You've hit your limit · resets 3pm (Asia/Seoul)", Date.parse("2026-12-24T06:00:00Z")],
    ["You've hit your session limit · resets 1:40am (Asia/Singapore)", Date.parse("2026-12-24T17:40:00Z")],
    ["Cloud Code Assist API error (429): Individual quota reached. Resets in 3h2m10s.", AT + 3 * HOUR + 130_000],
    ["You've hit your usage limit. Upgrade to Pro or try again in 2 hours 10 minutes.", AT + 2 * HOUR + 600_000],
    ["You've hit your weekly limit. Try again at 2026-12-26T00:00:00Z.", Date.parse("2026-12-26T00:00:00Z")],
    ["Usage limit reached", AT + HOUR],
    ["已修好登录限流的问题", undefined],
    [`文档里写了 usage limit reached 的处理办法。${"说明".repeat(400)}`, undefined],
  ];
  for (const [text, expected] of cases) it(text.slice(0, 40), () => assert.equal(quotaResetAt(text, AT), expected));
});

describe("会话记录", () => {
  const read = (entries: Entry[], extra: Partial<Transcript> = {}) =>
    readTranscript({
      entries, role: "writer", settled: true, updatedAt: AT, discarded: false,
      keyOf: (id) => (id.startsWith("f:") ? id.slice(2) : undefined), ...extra,
    });
  const ask = (id: string, at = AT): Entry => ({ at, type: "message", id });
  const reply = (text: string, at = AT + 1): Entry => ({ at, type: "reply", text });

  it("读出结果和说明", () => {
    const { turns } = read([ask("f:a"), reply('代码里写 `f("{x}")` 没错\n\n```json\n{"result":"declined"}\n```')]);
    assert.deepEqual(turns, [{ key: "a", outcome: { kind: "declined" }, report: '代码里写 `f("{x}")` 没错' }]);
  });
  it("说明里指向本机文件的链接只留文字和行号，网址不动", () => {
    const { turns } = read([ask("f:a"), reply('见 [src/a.js:6](file:///Users/x/a.js#L6)、[b](/Users/x/b)、[c.js](file:///x/c.js#L5-L14) 和 [文档](https://e.com/d)\n{"result":"finished"}')]);
    assert.equal(turns[0]!.report, "见 src/a.js:6、b、c.js:5-14 和 [文档](https://e.com/d)");
  });
  it("还在跑的活没有结果", () => {
    assert.deepEqual(read([ask("f:a"), reply("我先看看")], { settled: false }).turns, [{ key: "a" }]);
  });
  it("停在半路、报错、被停掉都算崩溃", () => {
    const kind = (entries: Entry[], extra: Partial<Transcript> = {}) => read(entries, extra).turns[0]!.outcome?.kind;
    assert.equal(kind([ask("f:a")]), "crashed");
    assert.equal(kind([ask("f:a"), reply("开始"), { at: AT + 2, type: "other" }]), "crashed");
    assert.equal(kind([ask("f:a"), reply("开始")], { error: "掉线" }), "crashed");
    assert.equal(kind([ask("f:a"), reply("开始")], { stopRequestedAt: AT + 5 }), "crashed");
    assert.equal(kind([ask("f:a"), reply('{"result":"finished"}')], { discarded: true }), "crashed");
  });
  it("因单子暂停被停掉的记为 paused，已出结论或后续新活不受影响", () => {
    const kind = (entries: Entry[], extra: Partial<Transcript> = {}) => read(entries, extra).turns.at(-1)!.outcome?.kind;
    assert.equal(kind([ask("f:a"), reply("开始")], { stopRequestedAt: AT + 5, pausedAt: AT + 5 }), "paused");
    assert.equal(kind([ask("f:a"), reply('{"result":"finished"}')], { stopRequestedAt: AT + 5, pausedAt: AT + 5 }), "finished");
    assert.equal(kind([ask("f:a"), reply("开始"), ask("f:b", AT + 10)], { stopRequestedAt: AT + 5, pausedAt: AT + 5 }), "crashed");
  });
  it("正常结束但没按格式回复：改代码和审核都算 malformed", () => {
    assert.equal(read([ask("f:a"), reply("做完了")]).turns[0]!.outcome?.kind, "malformed");
    assert.equal(read([ask("f:a"), reply("通过")], { role: "review" }).turns[0]!.outcome?.kind, "malformed");
  });
  it("审核结论：短编号补全，对不上的照原样", () => {
    const head = "0123456789abcdef0123456789abcdef01234567";
    const verdict = (h: string) => read([ask("f:a"), reply(`{"pass":true,"head":"${h}"}`)], { role: "review", head }).turns[0]!.outcome;
    assert.deepEqual(verdict("0123456"), { kind: "verdict", pass: true, head });
    assert.deepEqual(verdict("fffffff"), { kind: "verdict", pass: true, head: "fffffff" });
  });
  it("人发的消息不算派活，还是原来的活", () => {
    const { turns, humanAt } = read([ask("f:a"), reply("我先看看"), ask("app-1", AT + 3), reply('好\n{"result":"finished"}', AT + 4)]);
    assert.deepEqual(turns, [{ key: "a", outcome: { kind: "finished" }, report: "好" }]);
    assert.equal(humanAt, AT + 3);
  });
  it("额度用完后让它继续的那条消息，不算人在操作", () => {
    const { turns, humanAt } = read([ask("f:a"), reply("Usage limit reached"), ask("plugin-1", AT + 2), reply('好\n{"result":"finished"}', AT + 4)]);
    assert.deepEqual(turns, [{ key: "a", outcome: { kind: "finished" }, report: "好" }]);
    assert.equal(humanAt, undefined);
  });
  it("只有最后停在额度提示上才算用完额度", () => {
    assert.equal(read([ask("f:a"), reply("Usage limit reached")]).quotaUntil, AT + 1 + HOUR);
    assert.equal(read([ask("f:a"), reply("Usage limit reached"), ask("f:b"), reply("好")]).quotaUntil, undefined);
  });
  it("Bug 分诊结论：识别有效三档裁决与非法格式", () => {
    const ok = read([ask("f:a"), reply('经核实为主干崩溃\n{"decision":"queue","severity":"p0"}')], { role: "triage" }).turns[0]!;
    assert.deepEqual(ok.outcome, { kind: "triage", decision: "queue", severity: "p0" });
    assert.equal(ok.report, "经核实为主干崩溃");
    const bad = read([ask("f:a"), reply('{"decision":"unknown","severity":"p0"}')], { role: "triage" }).turns[0]!;
    assert.deepEqual(bad.outcome, { kind: "malformed" });
  });
  it("批量分诊独立解析每行，重复编号、缺少报告和无效等级只影响对应单", () => {
    const verdict = { issue: 2, decision: "ask", severity: "p2", report: "可见偏差 {x}" };
    const lines = [{ ...verdict, issue: 1 }, verdict, { ...verdict, issue: 1, decision: "skip" },
      { ...verdict, issue: 3, severity: "bad" }, { ...verdict, issue: 4, report: "" }].map((v) => JSON.stringify(v));
    lines.push("{未写完");
    const turn = read([ask("f:a"), reply(lines.join("\n"))], { role: "triage" }).turns[0]!;
    assert.deepEqual(turn.outcome, { kind: "triageBatch", results: [verdict] });
    const interrupted = read([ask("f:a"), reply(lines.join("\n")), { type: "error", at: AT + 2, text: "断网" }], { role: "triage" });
    assert.deepEqual(interrupted.turns[0]!.outcome, turn.outcome);
    const invalid = read([ask("f:a"), reply('{"issue":"5","decision":"queue","severity":"p0"}')], { role: "triage" });
    assert.equal(invalid.turns[0]!.outcome?.kind, "malformed");
  });
  it("结论只认结尾那段，正文里的 JSON 和代码不算", () => {
    assert.equal(lastJson("函数写成 { return a } 就行"), undefined);
    assert.equal(lastJson('格式是 {"pass":true}，我还没审完'), undefined);
    assert.deepEqual(lastJson('例子 {"pass":true}\n{"pass":false}')?.data, { pass: false });
  });
});
