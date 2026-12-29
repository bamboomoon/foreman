/** 面板上的文字和筛选，不依赖界面 */
import type { Board, Card } from "./board.ts";
import { split } from "./models.ts";

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
export const RECENT = 7 * DAY;

export function duration(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / MINUTE));
  if (minutes < 1) return "不到 1 分钟";
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} 小时 ${minutes % 60} 分` : `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

export function timeText({ column, since, until }: Pick<Card, "column" | "since" | "until">, now: number): string {
  if (column === "queued") return `排了 ${duration(now - since)}`;
  if (column === "skipped") return `${duration(now - since)}前跳过`;
  if (column === "done" && until !== undefined) return `用了 ${duration(until - since)}，${duration(now - until)}前完成`;
  return `已用 ${duration(now - since)}`;
}

/** 今天只写钟点，别的日子带上日期 */
export function whenText(at: number, now: number): string {
  const time = new Date(at).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
  const day = (t: number) => new Date(t).toDateString();
  if (day(at) === day(now)) return `今天 ${time}`;
  if (day(at) === day(now + DAY)) return `明天 ${time}`;
  if (day(at) === day(now - DAY)) return `昨天 ${time}`;
  return `${new Date(at).getMonth() + 1}月${new Date(at).getDate()}日 ${time}`;
}

/** 只读试跑读得怎么样 */
export function trialText({ readAt, error }: NonNullable<Board["projects"][number]["trial"]>, cards: Card[], now: number): { text: string; tone: "muted" | "success" | "danger" } {
  const count = cards.filter((c) => c.column !== "done" && c.column !== "skipped").length;
  const read = readAt === undefined ? "" : `${whenText(readAt, now)} 读到 ${count} 张没做完的单，什么都没改`;
  if (error) return { text: [`没读成功：${error}`, read && `上次 ${read}`].filter(Boolean).join("。"), tone: "danger" };
  return read ? { text: read, tone: "success" } : { text: "正在读…", tone: "muted" };
}

export interface Filter { repo: string; machine: string; allDone: boolean; includeSkipped?: boolean }

const COLUMN_ORDER: Record<Card["column"], number> = { attention: 0, working: 1, queued: 2, done: 3, skipped: 4 };

export function visible(cards: Card[], { repo, machine, allDone, includeSkipped = false }: Filter, now: number): Card[] {
  return cards
    .filter((c) => !repo || c.repo === repo)
    // 还没有机器的单，选了机器也显示：哪台都可能接
    .filter((c) => !machine || !c.machine || c.machine.name === machine)
    .filter((c) => includeSkipped || c.column !== "skipped")
    .filter((c) => allDone || c.column !== "done" || now - (c.until ?? c.since) < RECENT)
    .sort((a, b) => {
      const col = COLUMN_ORDER[a.column] - COLUMN_ORDER[b.column];
      if (col !== 0) return col;
      if (a.column === "done" || a.column === "skipped") return (b.until ?? b.since) - (a.until ?? a.since);
      if (a.column === "queued") return (a.queueRank ?? 3) - (b.queueRank ?? 3) || a.since - b.since;
      return a.since - b.since;
    });
}

/** 模型和思考档位，没选档位就只写模型 */
export function agentText({ model, thinking }: { model: string; thinking?: string | undefined }): string {
  return [split(model).model, thinking].filter(Boolean).join(" ");
}
