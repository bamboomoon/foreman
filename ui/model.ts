import type { Card, Column, Command } from "../shared/board.ts";
import { timeText } from "../shared/format.ts";

export const GROUPS: Record<Column, string> = { attention: "待你处理", working: "进行中", queued: "排队", done: "可以合并", skipped: "已跳过" };
export const MAIN_GROUPS: Column[] = ["attention", "working", "queued", "done"];
export const TOOLS = { alma: "Alma", "alma-herdr": "Alma Herdr", paseo: "Paseo" };
export const idOf = (card: Pick<Card, "repo" | "ref">) => `${card.repo} ${card.ref}`;
/** 同一个人名下的仓库多，只显示后半截 */
export const shortName = (repo: string) => repo.split("/")[1]!;
export const statusOf = ({ column, step, hints, paused }: Card) =>
  column === "done" ? (hints.find((h) => h.startsWith("先合并")) ?? hints[0] ?? "现在就能合并") : paused ? `已暂停 · ${step}` : step;
export const timeOf = (card: Card) => timeText(card, Date.now());

export function bugBadgeOf(bug: Card["bug"]): { label: string; color: string } | undefined {
  if (!bug) return undefined;
  if (bug.severity === "p0") return { label: "Bug P0", color: "red" };
  if (bug.severity === "p1") return { label: "Bug P1", color: "orange" };
  if (bug.severity === "p2") return { label: "Bug P2", color: "yellow" };
  return { label: "Bug", color: "orange" };
}

export const ACTIONS: Record<Command, { label: string; confirm?: string; danger?: boolean }> = {
  approve: { label: "入队修复" },
  skip: { label: "跳过不修" },
  retriage: { label: "重新分诊" },
  continue: { label: "重新处理", confirm: "重新接手这个 PR，处理新评论、冲突和新提交，次数从零算。想让它改什么，先在 PR 上评论。" },
  release: { label: "换一台机器做", confirm: "这台机器停手，等另一台机器接着做。没有别的机器时会一直等着。" },
  stop: { label: "停手", confirm: "Foreman 不再管这个 PR，会话会停掉，代码和 PR 都留着。", danger: true },
  close: { label: "不做了", confirm: "会关闭这张 Issue，并停掉会话。", danger: true },
  unqueue: { label: "取消排队" },
};
