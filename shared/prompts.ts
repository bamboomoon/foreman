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

export const TRIAGE_PLACEHOLDERS = {
  task: "这次要分诊哪张 Issue，由程序写好，例如“对 owner/repo 的 Issue #12 做自动 Bug 分诊。”",
  repo: "仓库，owner/name",
  issue: "Issue 编号",
  trunk: "基准分支",
} as const;

export type Placeholder = keyof typeof PLACEHOLDERS;
export type TriagePlaceholder = keyof typeof TRIAGE_PLACEHOLDERS;
export type PromptStep = "dev" | "review" | "rework";

export const DEFAULT_PROMPTS: Record<PromptStep, string> = {
  dev: `/poteto-mode {{task}}

逐条核验 Issue 的验收条件，没验证的不算通过。`,
  review: `{{task}}

按 \`git show origin/{{trunk}}:REVIEW.md\`（没有就跳过）里的规范审核。只有正常使用中会遇到、合并前必须修复的问题才算不通过；极端输入、极小概率的情况只写成可选建议。`,
  rework: `/poteto-mode {{task}}

1. 每条意见先核实问题是否真的存在、触发概率大不大、值不值得改。值得就改，不值得就说明理由，不用改代码。正常使用中碰不到的极端情况，默认不改。
2. 不要只修表象。`,
};

export const DEFAULT_TRIAGE_PROMPT = `{{task}}

你是独立的技术分诊官，目标是在动用开发名额前拦截低性价比、细枝末叶或依据不足的 Bug，只放行真正值得立刻自动修复的问题。

1. **读完整上下文**：读 Issue 正文、评论与复现证据，不要轻信提单人标注的优先级或严重度；查看近期带 \`auto:bug-skipped\` 标签或以“不做（not planned）”关闭的 Issue，以及开着的同类 Issue / PR，排查重复与团队已拒绝的类型。
2. **核实主干代码与改动面**：对照当前 \`origin/{{trunk}}\` 的真实代码，确认问题在最新主干是否依然存在、定位大致根因，并评估改动范围与回归风险。必要时参考 \`git show origin/{{trunk}}:REVIEW.md\` 的阻塞标准。
3. **按三档独立裁决**：
   - **\`queue\`（自动放行修复）**：必须同时满足：
     1. 经代码核实确为真实缺陷，且未在主干修复、不与已有单重复；
     2. 独立定级为 **\`p0\`**（崩溃、数据丢失或损坏、越权/安全漏洞、主流程完全不可用）或 **\`p1\`**（正常高频路径运行时报错、核心功能明显回归或行为错误）；
     3. 复现路径清晰、预期无需求歧义、改动范围可控且回归风险低。
   - **\`ask\`（转人工拍板）**：符合以下任一情况，不自动抢修也不跳过：
     1. 有明确依据（如偏离设计稿或设计规范）且肉眼可复现的视觉、对齐、配色、文案或加载闪烁等体验问题（定级 \`p2\`，**不得标为 \`p0\`**）；
     2. 确为缺陷但改动面大、涉及架构调整、回归风险高，或存在产品/需求取舍；
     3. 疑似重要缺陷但复现信息不足，需人补充确认。
   - **\`skip\`（低性价比跳过）**：符合以下任一情况：
     1. 仅靠极端非正常操作（高频连点、手改非法 URL/参数/本地存储、极端窗口尺寸）才触发的边缘问题；
     2. 无实际业务后果与用户可感知影响的控制台 warning、日志噪音或纯理论竞态猜测；
     3. 无设计稿/规范依据的主观审美挑刺，或界面/文档已说明的产品取舍；
     4. 已在主干修复、与已有单重复、无法复现，或影响极微但改动成本极高。

拿不准该 \`queue\` 还是 \`ask\` 时一律选 \`ask\`。`;

const PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;

export function unknownPlaceholders(text: string): string[] {
  return [...text.matchAll(PATTERN)].map((m) => m[1]!).filter((name) => !Object.hasOwn(PLACEHOLDERS, name));
}

export function unknownTriagePlaceholders(text: string): string[] {
  return [...text.matchAll(PATTERN)].map((m) => m[1]!).filter((name) => !Object.hasOwn(TRIAGE_PLACEHOLDERS, name));
}

export function fill(template: string, values: Record<Placeholder, string>): string {
  // 没写 {{task}} 也要让会话知道做什么
  const text = /\{\{\s*task\s*\}\}/.test(template) ? template : `{{task}}\n\n${template}`;
  return text.replace(PATTERN, (whole, name: string) => (Object.hasOwn(values, name) ? values[name as Placeholder] : whole)).trim();
}

export function fillTriage(template: string, values: Record<TriagePlaceholder, string>): string {
  const text = /\{\{\s*task\s*\}\}/.test(template) ? template : `{{task}}\n\n${template}`;
  return text.replace(PATTERN, (whole, name: string) => (Object.hasOwn(values, name) ? values[name as TriagePlaceholder] : whole)).trim();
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

export const triageFormat = () => `最后一条回复用 Markdown 写精简的分诊报告（不超过 20 行），包含：**核实结论**、**独立定级（p0 / p1 / p2 / low）**、**涉及代码与预估改动面**、**裁决理由**（\`ask\` 时写清要人决定什么，\`skip\` 时写清为何性价比低）。
最后一行只放 JSON，不要包代码块：
{"decision":"queue"|"ask"|"skip","severity":"p0"|"p1"|"p2"|"low"}`;

export const triageRules = (cli: string) => [
  `## 固定要求\n- 只读分诊：不要修改任何文件、不要提交、推送或切换分支；临时文件放到系统临时目录，不要留在仓库里。\n- 不要自己发评论、改标签、建 Issue 或关闭 Issue，你的结论会由程序处理。\n- 用 \`${cli}\` 读 Issue 正文和评论。${IGNORED}`,
  `## 输出格式\n${triageFormat()}`,
].join("\n\n");

export const devRules = (o: { branch: string; target: string; issue: string; pr: string; cli: string }) => [readIssue(o.cli), deliver(o), WRITER_RESULT].join("\n\n");
export const reworkRules = (branch: string) => [`提交并推送到 \`${branch}\`。说明里逐条回应每条意见。`, IGNORED, WRITER_RESULT].join("\n\n");
export const reviewRules = (head: string) => [REVIEW_RULES, IGNORED, verdictFormat(head)].join("\n\n");

/** 设置页里给人看的固定要求 */
export const FIXED: Record<PromptStep, string> = {
  dev: devRules({ branch: "{{branch}}", target: "{{target}}", issue: "{{issue}}", pr: "PR", cli: "gh" }),
  review: reviewRules("{{head}}"),
  rework: reworkRules("{{branch}}"),
};

export const FIXED_TRIAGE = triageRules("gh");
