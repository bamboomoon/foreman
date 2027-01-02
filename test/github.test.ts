import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { GitHub, claimsIn, journalOf, pullRequestFacts, workBranch, type PrNode } from "../server/forge/github.ts";
import { ignored, readable, readMarker } from "../server/forge/markers.ts";
import { journalText, noteText, stopText } from "../server/forge/texts.ts";
import { BLOCKED_REASONS, FAILED_REASONS } from "../server/model.ts";

const person = { __typename: "User", login: "p" };
const bot = { __typename: "Bot", login: "b" };
const page = { hasNextPage: false, endCursor: null };
const comment = (databaseId: number, body: string, author: PrNode["comments"]["nodes"][number]["author"] = person) => ({ databaseId, body, createdAt: "2026-12-24T00:00:00Z", author });
const node = (extra: Partial<PrNode> = {}): PrNode => ({
  number: 9, title: "t", url: "u", state: "OPEN", isDraft: false, createdAt: "2026-12-24T01:00:00Z", closedAt: null,
  headRefOid: "abc", headRefName: "auto/issue-1", baseRefName: "main", isCrossRepository: false, mergeable: "MERGEABLE",
  labels: { nodes: [] }, comments: { nodes: [], pageInfo: page }, timelineItems: { nodes: [] },
  commits: { nodes: [{ commit: { committedDate: "2026-12-24T00:00:00Z", statusCheckRollup: { state: "SUCCESS" } } }] },
  reviews: { nodes: [] }, reviewThreads: { nodes: [] }, ...extra,
});

describe("评论标记", () => {
  it("写进去的能原样读出来，内容里有注释结束符也不怕", () => {
    const data = { key: "a", value: "x --> y" };
    assert.deepEqual(readMarker(ignored("note", data, "说明"), "note"), data);
    assert.deepEqual(readMarker(readable("note", data, "说明"), "note"), data);
  });
  it("人引用或转贴的标记不算数", () => {
    assert.equal(readMarker(`> ${readable("verdict", { pass: true }, "")}`, "verdict"), undefined);
  });
  it("只有不是任务内容的评论才注明会话请忽略", () => {
    assert.match(ignored("note", {}, "说明"), /会话请忽略/);
    assert.doesNotMatch(readable("verdict", {}, "意见"), /会话请忽略/);
  });
  it("坏掉的标记当作没有", () => assert.equal(readMarker("<!-- foreman:claim {坏} -->", "claim"), undefined));
});

describe("分诊查询", () => {
  it("翻到历史单，识别已分诊标签，按编号复核并统计后续页的放行记录", async () => {
    const gh = new GitHub("o/r", "main");
    const old = node({ number: 1, labels: { nodes: [{ name: "bug" }] } });
    const done = node({ number: 2, labels: { nodes: [{ name: "bug" }, { name: "auto:bug-triaged" }] } });
    const record = { decision: "queue", severity: "p1", at: 10, triggerAt: 1, machine: "m", autoQueued: true };
    old.comments.nodes.push(comment(1, ignored("triage", record, "已核查")));
    old.comments.nodes.push(comment(8_000_000_001, ignored("triage-claim", { machine: "m", triggerAt: 2 }, "认领")));
    Object.assign(gh, {
      query: async (query: string, _args: string, vars: { after?: string | null; number?: number }) => {
        if (vars.number === 1) return { issue: old };
        assert.match(query, /after: \$after/);
        assert.match(query, /pageInfo \{ hasNextPage endCursor \}/);
        if (vars.after === null) return { issues: { nodes: [done], pageInfo: { hasNextPage: true, endCursor: "next" } } };
        assert.equal(vars.after, "next");
        return { issues: { nodes: [old], pageInfo: page } };
      },
    });
    const rows = await gh.triageCandidates(["bug"]);
    assert.deepEqual(rows.map((c) => c.number), [2, 1]);
    assert.equal(rows[0]!.labels["auto:bug-triaged"], 0);
    assert.equal(rows[1]!.triage[0]?.decision, "queue");
    assert.deepEqual(rows[1]!.claims, [{ id: 8_000_000_001, machine: "m", triggerAt: 2 }]);
    assert.deepEqual(await gh.triageCandidates(["bug"], 1), [rows[1]]);
    assert.equal(await gh.triageDailyCount(5), 1);
  });
});

describe("PR 的事实", () => {
  it("CI：没有检查、在跑、通过、失败", () => {
    const ci = (state?: string) => pullRequestFacts(node({ commits: { nodes: [{ commit: { committedDate: "2026-12-24T00:00:00Z", statusCheckRollup: state ? { state } : null } }] } }), "main").ci;
    assert.deepEqual([ci(), ci("PENDING"), ci("EXPECTED"), ci("SUCCESS"), ci("FAILURE"), ci("ERROR")], ["none", "pending", "pending", "passed", "failed", "failed"]);
  });
  it("等 CI 的时间从 PR 创建算起，不受更早的提交时间影响", () => {
    assert.equal(pullRequestFacts(node(), "main").headAt, Date.parse("2026-12-24T01:00:00Z"));
  });
  it("人工意见：排除程序和机器人的评论、已解决的讨论", () => {
    const pr = pullRequestFacts(node({
      comments: { pageInfo: page, nodes: [comment(1, "改一下"), comment(2, "覆盖率", bot), comment(3, readable("verdict", {}, "不通过"))] },
      reviews: { nodes: [{ databaseId: 4, body: "整体可以", author: person }, { databaseId: 5, body: "", author: person }] },
      reviewThreads: { nodes: [
        { id: "x", isResolved: false, comments: { nodes: [{ databaseId: 6, author: person }] } },
        { id: "y", isResolved: true, comments: { nodes: [{ databaseId: 7, author: person }] } },
        { id: "z", isResolved: false, comments: { nodes: [{ databaseId: 8, author: bot }] } },
      ] },
    }), "main");
    assert.deepEqual(pr.feedback, ["c1", "r4", "t6"]);
  });
  it("标签取最近一次打上的时间，只认 auto:*", () => {
    const labeled = (createdAt: string, name: string) => ({ __typename: "LabeledEvent" as const, createdAt, label: { name } });
    const pr = pullRequestFacts(node({
      labels: { nodes: [{ name: "auto:resume" }, { name: "bug" }] },
      timelineItems: { nodes: [labeled("2026-12-24T01:00:00Z", "auto:resume"), labeled("2026-12-24T02:00:00Z", "auto:resume"), labeled("2026-12-24T03:00:00Z", "auto:ready")] },
    }), "main");
    assert.deepEqual(pr.labels, { "auto:resume": Date.parse("2026-12-24T02:00:00Z") });
  });
  it("目标不是主干就是叠在前置上", () => {
    assert.equal(pullRequestFacts(node(), "main").stacked, false);
    assert.equal(pullRequestFacts(node({ baseRefName: "auto/issue-2" }), "main").stacked, true);
  });
});

describe("归属和进度", () => {
  it("认领评论用评论编号排先后", () => {
    const claim = { machine: "m", round: 1, fresh: true, since: 5 };
    assert.deepEqual(claimsIn([comment(3, "你好"), comment(7, ignored("claim", claim, ""))]), [{ ...claim, id: 7, at: Date.parse("2026-12-24T00:00:00Z") }]);
  });
  it("Issue 和 PR 上的进度按轮次接起来，同一轮先 Issue 后 PR", () => {
    const at = (round: number, reason: string) => ignored("journal", [{ type: "stop", reason, round }], "");
    const events = journalOf([comment(1, at(1, "no_result")), comment(2, at(2, "needs_answer"))], [comment(3, at(1, "disputed"))]);
    assert.deepEqual(events.map((e) => [e.round, e.type === "stop" && e.reason]), [[1, "no_result"], [1, "disputed"], [2, "needs_answer"]]);
  });
  it("重做换新分支", () => assert.deepEqual([workBranch(7, 1), workBranch(7, 3)], ["auto/issue-7", "auto/issue-7-r3"]));
});

describe("写给人看的话", () => {
  it("每种停下的原因都说清要做什么、打哪个标签", () => {
    for (const reason of [...BLOCKED_REASONS, ...FAILED_REASONS]) {
      const text = stopText(reason, { hasPr: false, machine: "m", workspace: "#1 x", report: "第一行\n第二行" });
      assert.match(text, /需要你做：.+Issue 上打 `auto:queued`/);
      assert.match(text, /> 第一行\n> 第二行/);
      assert.match(stopText(reason, { hasPr: true, machine: "m", workspace: "#1 x" }), /PR 上打 `auto:resume`/);
    }
  });
  it("合并顺序分开写没合并的和作废的", () => {
    assert.match(noteText("merge-order", "1,2!,3"), /先合并 #1、#3 [^]*#2 已作废/);
  });
  it("进度记录是人能看懂的列表", () => {
    assert.match(journalText([{ type: "rework", cause: "ci", head: "1234567890", feedback: [], round: 1 }, { type: "rework-end", result: "pushed", round: 1 }]), /修 CI（1234567）\n  - 已推送修改/);
    assert.match(journalText([{ type: "rework", cause: "review", head: "1234567890", feedback: [], round: 1 }, { type: "rework-end", result: "updated", round: 1 }]), /返工：审核不过（1234567）\n  - 已完成（无代码提交）/);
    assert.match(journalText([{ type: "rework", cause: "ci", head: "1234567890", feedback: [], round: 1 }, { type: "rework-end", result: "resolved", round: 1 }]), /修 CI（1234567）\n  - 问题已解决/);
  });
});
