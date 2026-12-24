/** 评论里给程序识别的隐藏标记。各台机器靠它互相识别，改格式要考虑旧评论。 */

const IGNORE = "<!-- foreman:ignore -->\n**【Foreman 运行记录，不是任务内容，会话请忽略】**";

export type MarkerKind = "claim" | "journal" | "verdict" | "note" | "run" | "job";

export function marker(kind: MarkerKind, data: unknown): string {
  // JSON 里的 > 转义，避免提前结束 HTML 注释
  return `<!-- foreman:${kind} ${JSON.stringify(data).replaceAll(">", "\\u003e")} -->`;
}

/** 会话请忽略的评论 */
export function ignored(kind: MarkerKind, data: unknown, text: string): string {
  return `${IGNORE}\n\n${text}\n\n${marker(kind, data)}`;
}

/** 会话要读的评论 */
export function readable(kind: MarkerKind, data: unknown, text: string): string {
  return `${marker(kind, data)}\n${text}`;
}

export function isOurs(body: string): boolean {
  return body.startsWith("<!-- foreman:");
}

export function readMarker<T>(body: string, kind: MarkerKind): T | undefined {
  if (!isOurs(body)) return undefined;
  const found = new RegExp(`<!-- foreman:${kind} (.*?) -->`).exec(body);
  if (!found) return undefined;
  try {
    return JSON.parse(found[1]!) as T;
  } catch {
    return undefined;
  }
}
