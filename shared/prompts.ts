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
  task: "本批要分诊的 Issue 列表，由程序填写。",
  repo: "仓库，owner/name",
  issue: "本批 Issue 编号，多个编号以逗号分隔",
  trunk: "基准分支",
} as const;

export type Placeholder = keyof typeof PLACEHOLDERS;
export type TriagePlaceholder = keyof typeof TRIAGE_PLACEHOLDERS;
export type PromptStep = "dev" | "review" | "rework";

export const DEFAULT_PROMPTS: Record<PromptStep, string> = {
  dev: `{{task}}

## 验收要求
- 逐条核验 Issue 的验收条件，未实际验证的不算通过。`,
  review: `{{task}}

## 审核标准
- 按 \`git show origin/{{trunk}}:REVIEW.md\`（没有就跳过）里的规范审核。
- 只有正常使用中会遇到、合并前必须修复的问题才判不通过；脱离正常使用习惯或概率极低的情况只列为可选建议。

## 意见格式
- **通过**：简述核对范围与结论。
- **不通过**：逐条列出必须修复的问题，每条包含：
  - **标题**：触发条件与后果
  - **位置与根因**：仓库相对路径 \`path:line\`（不要写本机绝对路径或 \`file://\` 链接）、错在哪及根因，注明已实跑还是读代码推断
  - **触发路径与实际结果**
  - **预期行为及依据**（需求、契约或规范）
  - **验收标准**（修好后可验证的外部行为）
- **边界**：只写查到的事实与标准，不写修复方向或具体改法，也不转述审查工具给出的修法。
- **可选建议**：另起一节列出，注明不影响通过。`,
  rework: `{{task}}

## 返工原则
- 逐条核实意见：问题是否真实存在、触发概率大不大、值不值得改。值得就改，不值得就说明理由、不用改代码；正常使用中碰不到的极端情况默认不改。
- 不要只修表象，从根因解决。`,
};

export const DEFAULT_TRIAGE_PROMPT = `{{task}}

## 目标
- 在动用开发名额前拦截低性价比或需人拍板的单，只把真实、高价值、低风险可自动修好的缺陷放进开发队列。

## 核查步骤
- **读完整上下文**：读 Issue 正文、评论与复现证据，不轻信提单人标注的优先级；查看近期带 \`auto:bug-skipped\` 或以“不做（not planned）”关闭的 Issue 及开着的同类 Issue/PR，排查重复与团队已拒修的问题类型。
- **核实主干代码**：对照 \`origin/{{trunk}}\` 真实代码确认问题是否仍存在、定位大致根因、评估改动面与回归风险；必要时参考 \`git show origin/{{trunk}}:REVIEW.md\` 的阻塞标准。

## 裁决标准
- **\`queue\`（自动放行修复）**：同时满足：
  - 经代码核实确为未修复、不重复的真实缺陷，预期清晰、改动可控且回归风险低；
  - 独立定级为 \`p0\`（系统不可用、数据损坏或安全越权）或 \`p1\`（影响真实用户高频正常使用的功能错误或回归）。
- **\`ask\`（转人工拍板）**：满足任一：
  - 有明确设计稿或规范依据、用户肉眼可感知的界面或交互体验问题（定级 \`p2\`，**不得标 \`p0\`**）；
  - 确为真实缺陷，但改动面大、回归风险高或涉及产品取舍；
  - 疑似重要缺陷，但现有复现信息不足以判断。
- **\`skip\`（低性价比跳过）**：满足任一：
  - 脱离真实用户正常使用习惯才能触发的边缘场景，或无实际业务后果、用户无感知的技术噪音与纯理论推测；
  - 缺少设计或规范依据的主观挑刺，或属于已说明的产品取舍；
  - 已修复、重复、无法复现，或收益极微而改动成本高。
- 拿不准 \`queue\` 还是 \`ask\` 时一律选 \`ask\`。

## 报告格式
- 精简分诊报告（不超过 20 行），包含：**核实结论**、**独立定级（\`p0\`/\`p1\`/\`p2\`/\`low\`）**、**涉及代码与预估改动面**、**裁决理由**（\`ask\` 写清要人决定什么，\`skip\` 写清为何性价比低）。`;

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
- 后台任务和子代理都结束、代码都已提交并推送后，再结束会话。
- ${NO_COMMENTS}
- 最后一条回复先用 Markdown 写说明，最后一行只放结果 JSON，三选一：
  - \`{"result":"finished"}\`：做完了。说明写改了什么、怎么验证的（若审核意见或评论仅需更新 PR 标题或正文，更新后同样回复此项）。
  - \`{"result":"declined"}\`：看过了，不需要改代码。说明逐条写理由。
  - \`{"result":"question"}\`：必须由人决定才能继续。先推送已有进度，说明写卡在哪里、试过什么、要人决定什么。`;

export const REVIEW_RULES = `## 运行要求
- 只读审核：不要改代码、提交、推送或切换分支；临时文件放到系统临时目录，不要留在仓库里。
- 独立审核：不要参考其他审核者对当前提交的结论。
- ${NO_COMMENTS}
- ${IGNORED}`;

export const verdictFormat = (head: string) => `## 输出协议
- 最后一条回复先用 Markdown 写审核意见（不要加一级或二级标题，如需分节从 \`###\` 开始），最后一行只放结论 JSON，\`pass\` 在没有合并前必须修复的问题时为 \`true\`，否则为 \`false\`：
{"pass":true,"head":"${head}"}`;

const deliver = (o: { branch: string; target: string; issue: string; pr: string }) =>
  `## 交付\n- 提交并推送到 \`${o.branch}\`，向 \`${o.target}\` 创建 ${o.pr}（不要用草稿），正文包含 \`Closes #${o.issue}\` 和验证证据。`;
const readIssue = (cli: string) => `## 开工前\n- 用 \`${cli}\` 读 Issue 正文和评论，以最新的人工答复为准。\n- ${IGNORED}`;

export const triageFormat = (batch = false) => batch ? `## 批量输出协议
- 对本批每张 Issue 独立核查、定级和裁决。只输出每张单自己的结论，禁止遗漏、重复或加入其他编号。
- 每行只放一个完整 JSON 对象，不要数组、代码围栏或额外文字。issue 填整数编号，report 填该单的核实证据、改动面和裁决理由，换行用 JSON 转义。
- decision 取 queue、ask、skip，severity 取 p0、p1、p2、low。只有 P0/P1 可选 queue。
- 格式示例（编号须替换为实际编号）：
{"issue":123,"decision":"ask","severity":"p2","report":"该单的分诊报告"}` : `## 输出协议
- 最后一条回复先用 Markdown 写分诊报告，最后一行只放结论 JSON（不要包代码块）：
{"decision":"queue"|"ask"|"skip","severity":"p0"|"p1"|"p2"|"low"}`;

export const triageRules = (cli: string, batch = false) => [
  `## 运行要求\n- 只读分诊：不要修改任何文件、不要提交、推送或切换分支；临时文件放到系统临时目录，不要留在仓库里。\n- 不要自己发评论、改标签、建 Issue 或关闭 Issue，你的结论会由程序处理。\n- 用 \`${cli}\` 读 Issue 正文和评论；${IGNORED}`,
  triageFormat(batch),
].join("\n\n");

export const devRules = (o: { branch: string; target: string; issue: string; pr: string; cli: string }) => [readIssue(o.cli), deliver(o), WRITER_RESULT].join("\n\n");
export const reworkRules = (branch: string) => [`## 运行要求\n- ${IGNORED}`, `## 交付\n- 提交并推送到 \`${branch}\`，说明里逐条回应每条意见。`, WRITER_RESULT].join("\n\n");
export const reviewRules = (head: string) => [REVIEW_RULES, verdictFormat(head)].join("\n\n");

/** 设置页里给人看的固定要求 */
export const FIXED: Record<PromptStep, string> = {
  dev: devRules({ branch: "{{branch}}", target: "{{target}}", issue: "{{issue}}", pr: "PR", cli: "gh" }),
  review: reviewRules("{{head}}"),
  rework: reworkRules("{{branch}}"),
};

export const FIXED_TRIAGE = `${triageRules("gh", true)}\n\n单张分诊时改用以下格式。\n${triageFormat()}`;
