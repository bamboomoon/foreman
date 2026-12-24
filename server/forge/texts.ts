/** 程序写在平台上的文字。只写事实和需要人做的事，不写给会话的指令。 */
import type { JournalEvent, ReworkCause, StopReason } from "../model.ts";

export const CAUSE: Record<ReworkCause, string> = { review: "审核不过", ci: "CI 失败", conflict: "有冲突", feedback: "有人工评论" };

export const STOP: Record<StopReason, { what: string; todo: string }> = {
  needs_answer: { what: "会话有问题要你决定", todo: "评论说明怎么定" },
  dependency_conflict: { what: "前置分支之间有冲突，会话没把握解决", todo: "说明取舍，或自己合好" },
  dependency_void: { what: "开工后，前置单作废了", todo: "改依赖或 PR 目标，或关闭这张单" },
  conflict: { what: "和目标分支有冲突，没有自动处理", todo: "自己解决冲突并推送" },
  disputed: { what: "会话认为不用改，问题却还在", todo: "判断听谁的，评论说明" },
  rework_exhausted: { what: "返工次数用完，仍没通过", todo: "看审核意见，给出方向或接手" },
  review_rejected: { what: "审核不通过，而返工步骤关着", todo: "自己改，或评论说明" },
  ci_failed: { what: "CI 失败，而返工步骤关着", todo: "自己改，或重跑 CI" },
  ci_missing: { what: "要求 CI，却一直没有出现", todo: "检查 CI 配置，或在设置里关掉 CI" },
  session_crashed: { what: "会话启动失败或中途崩溃，重试后仍不行", todo: "检查这台机器" },
  session_stuck: { what: "会话卡死，而且停不掉", todo: "在 Paseo 里手动停掉它" },
  no_result: { what: "会话结束了，没有提交，也没有说明", todo: "看会话记录" },
  no_verdict: { what: "审核者一直给不出结论", todo: "检查审核者的配置和账号" },
  unpushed: { what: "有代码没推送上去，留在本机工作区", todo: "检查推送权限，或手动推送" },
};

export function claimText(machine: string, offer: { round: number; fresh: boolean }): string {
  return `由机器 ${machine} ${offer.fresh ? "处理" : "接手"}（第 ${offer.round} 轮）。`;
}

export function stopText(reason: StopReason, o: { hasPr: boolean; machine: string; workspace: string; report?: string }): string {
  const { what, todo } = STOP[reason];
  const label = o.hasPr ? "PR 上打 `auto:resume`" : "Issue 上打 `auto:queued`";
  return [
    `**停下了：${what}。**`,
    ...(o.report ? [`会话的说明：\n\n${quote(o.report)}`] : []),
    `需要你做：${todo}，然后在 ${label} 继续。`,
    `机器 ${o.machine}，Paseo 工作区“${o.workspace}”。原因编号 \`${reason}\`。`,
  ].join("\n\n");
}

export function journalText(events: JournalEvent[]): string {
  const lines = events.flatMap((e) => {
    switch (e.type) {
      case "rework": return [`- 返工：${CAUSE[e.cause]}（${e.head.slice(0, 7)}）`];
      case "rework-end": return [e.result === "pushed" ? "  - 已推送修改" : "  - 说明无需修改"];
      case "stop": return [`- 停下：${STOP[e.reason].what}`];
      case "continue": return ["- 人要求继续，返工次数从零算"];
      case "done": return [`- 全部通过（${e.head.slice(0, 7)}）`];
      case "off": return ["- 人去掉了 `auto:pr`，停手"];
      default: return [];
    }
  });
  return `进度记录\n\n${lines.join("\n") || "- 开始"}`;
}

export function noteText(key: string, value: string): string {
  switch (key) {
    case "waiting":
      return value === "unreadable"
        ? "依赖写法读不出来，先排着。请检查依赖那一行。"
        : `前置 ${numbers(value.slice("void:".length))} 作废了，先排着。请改依赖，或重做前置。`;
    case "use-resume": return "这张单已经有 PR。要继续，请在 PR 上打 `auto:resume`。";
    case "release-on-issue": return "换机器请把 `auto:release` 打在 Issue 上。";
    case "reopen-issue": return "Issue 已经关闭，`auto:resume` 不起作用。要继续，请先重开 Issue，再打 `auto:queued`。";
    case "draft": return "PR 是草稿，转成正式 PR 后才会审核。";
    case "not-archived": return "工作区里有没提交或没推送的内容，没有归档。请处理后手动归档。";
    case "merge-order": {
      if (value === "landed") return "前置都已合并，这个 PR 已改为指向主干，不用再等。";
      const order = value.split(",");
      const live = order.filter((n) => !n.endsWith("!"));
      const gone = order.filter((n) => n.endsWith("!")).map((n) => n.slice(0, -1));
      return [
        ...(live.length ? [`请先合并 ${numbers(live.join())} 的 PR，再合并这个。前置都合并后，这个 PR 会自动改为指向主干。`] : []),
        ...(gone.length ? [`前置 ${numbers(gone.join())} 已作废，请确认这个 PR 还要不要。`] : []),
      ].join("\n\n");
    }
    default: return value;
  }
}

const numbers = (list: string) => list.split(",").map((n) => `#${n}`).join("、");
export const quote = (text: string) => text.trim().split("\n").map((l) => `> ${l}`).join("\n");
