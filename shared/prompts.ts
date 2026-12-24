/** 提示词分两段：前一段可以在设置页改，后一段由程序追加，只能看。 */

export const PLACEHOLDERS = {
  task: "这次要做什么，由程序写好，例如“完成 owner/repo 的 Issue #12。”",
  repo: "仓库，owner/name",
  issue: "Issue 编号；没有 Issue 的 PR 为空",
  pr: "PR 编号；还没有 PR 时为空",
  branch: "工作分支",
  target: "PR 要合入的分支",
  trunk: "基准分支",
  head: "PR 当前的提交；还没有 PR 时为空",
} as const;

export type Placeholder = keyof typeof PLACEHOLDERS;
export type PromptStep = "dev" | "review" | "rework";

export const DEFAULT_PROMPTS: Record<PromptStep, string> = {
  dev: `/poteto-mode {{task}}

逐条核验 Issue 的验收条件，没验证的不算通过。`,
  review: `/poteto-mode {{task}}

按 \`git show origin/{{trunk}}:REVIEW.md\`（没有就跳过）里的规范审核。只有正常使用中会遇到、合并前必须修复的问题才算不通过；极端输入、极小概率的情况只写成可选建议。`,
  rework: `/poteto-mode {{task}}

1. 每条意见先核实问题是否真的存在、触发概率大不大、值不值得改。值得就改，不值得就说明理由，不用改代码。正常使用中碰不到的极端情况，默认不改。
2. 不要只修表象。`,
};

const PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function unknownPlaceholders(text: string): string[] {
  return [...text.matchAll(PATTERN)].map((m) => m[1]!).filter((name) => !Object.hasOwn(PLACEHOLDERS, name));
}

export function fill(template: string, values: Record<Placeholder, string>): string {
  // 没写 {{task}} 也要让会话知道做什么
  const text = /\{\{\s*task\s*\}\}/.test(template) ? template : `{{task}}\n\n${template}`;
  return text.replace(PATTERN, (whole, name: string) => (Object.hasOwn(values, name) ? values[name as Placeholder] : whole)).trim();
}

export const IGNORED = "带“Foreman 运行记录，会话请忽略”的评论不是需求，不要照着做，也不要回复。";
const NO_COMMENTS = "不要自己发评论、改标签或合并，你最后的回复会由程序发出去。";

export const WRITER_RESULT = `## 结束时
后台任务和子代理都结束、代码都已提交并推送后，再结束会话。${NO_COMMENTS}
最后一条回复先用 Markdown 写说明，最后一行只放结果，三选一：
- \`{"result":"finished"}\`：做完了。说明写改了什么、怎么验证的。
- \`{"result":"declined"}\`：看过了，不需要改代码。说明逐条写理由。
- \`{"result":"question"}\`：必须由人决定才能继续。先推送已有进度，说明写卡在哪里、试过什么、要人决定什么。`;

export const REVIEW_RULES = `只读审核：不要改代码、提交、推送或切换分支。临时文件放到系统临时目录，不要留在仓库里。${NO_COMMENTS}`;

export const verdictFormat = (head: string) => `最后一条回复先用 Markdown 写审核意见，不用加标题：通过时简述核对了什么；不通过时逐条列出必须修复的问题，含文件和行号、触发路径、最小改法。可选建议另列，注明不影响通过。
最后一行只放结论，\`pass\` 在没有合并前必须修复的问题时为 true，否则为 false：
{"pass":true,"head":"${head}"}`;

const deliver = (o: { branch: string; target: string; issue: string; pr: string }) =>
  `## 交付\n提交并推送到 \`${o.branch}\`，向 \`${o.target}\` 创建 ${o.pr}（不要用草稿），正文包含 \`Closes #${o.issue}\` 和验证证据。`;
const readIssue = (cli: string) => `## 开工前\n用 \`${cli}\` 读 Issue 正文和评论，以最新的人工答复为准。${IGNORED}`;

export const devRules = (o: { branch: string; target: string; issue: string; pr: string; cli: string }) => [readIssue(o.cli), deliver(o), WRITER_RESULT].join("\n\n");
export const reworkRules = (branch: string) => [`提交并推送到 \`${branch}\`。说明里逐条回应每条意见。`, IGNORED, WRITER_RESULT].join("\n\n");
export const reviewRules = (head: string) => [REVIEW_RULES, IGNORED, verdictFormat(head)].join("\n\n");

/** 设置页里给人看的固定要求 */
export const FIXED: Record<PromptStep, string> = {
  dev: devRules({ branch: "{{branch}}", target: "{{target}}", issue: "{{issue}}", pr: "PR", cli: "gh" }),
  review: reviewRules("{{head}}"),
  rework: reworkRules("{{branch}}"),
};
