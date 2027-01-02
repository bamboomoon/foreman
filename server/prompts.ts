import { DEFAULT_PROMPTS, DEFAULT_TRIAGE_PROMPT, devRules, fill, fillTriage, IGNORED, reviewRules, reworkRules, triageFormat, triageRules, verdictFormat, WRITER_RESULT } from "../shared/prompts.ts";
import type { Snapshot } from "./forge/forge.ts";
import type { ReworkCause } from "./model.ts";
import type { Base } from "./sessions/sessions.ts";

export interface PromptContext {
  repo: string;
  words: { platform: string; cli: string; pr: string };
  trunk: string;
  snapshot: Snapshot;
  base?: Base;
  /** 发到已有的会话里，不是新会话 */
  resuming: boolean;
}

const number = (c: PromptContext) => c.snapshot.task.ref.split(":")[1];
const issueOf = (c: PromptContext) => `${c.repo} 的 Issue #${number(c)}`;
const prOf = (c: PromptContext) => `${c.repo} 的 ${c.words.pr} #${c.snapshot.task.pr!.number}`;
const join = (...parts: (string | false | undefined)[]) => parts.filter(Boolean).join("\n\n");

/** 可以在设置页改的那一段 */
function custom(c: PromptContext, template: string, task: string): string {
  const { task: t, branch, base } = c.snapshot;
  return fill(template, {
    task,
    repo: c.repo,
    issue: t.issue ? number(c)! : "",
    pr: t.pr ? String(t.pr.number) : "",
    branch,
    target: base ?? c.base?.target ?? c.trunk,
    trunk: c.trunk,
    head: t.pr?.head ?? "",
  });
}

export function devPrompt(c: PromptContext, template = DEFAULT_PROMPTS.dev): string {
  const { upstream, branch } = c.snapshot;
  const branchItems = [
    c.resuming
      ? `- 工作分支：\`${branch}\`（在已有进度上继续，不要重来）`
      : `- 工作分支：\`${branch}\`（若已有提交，在已有进度上继续，不要重来）`,
    upstream.length > 0 && `- 未合并前置：${upstream.map((u) => `#${u.number}`).join("、")} 的代码已在当前分支里，现在即可开工，不用等合并`,
  ].filter(Boolean);
  return join(
    custom(c, template, c.resuming
      ? `人已经处理了 ${issueOf(c)}，继续完成。`
      : `完成 ${issueOf(c)}。`),
    `## 分支与前置\n${branchItems.join("\n")}`,
    devRules({ branch, target: c.base?.target ?? c.trunk, issue: number(c)!, ...c.words }),
  );
}

export function basePrompt(c: PromptContext): string {
  const { target, unmerged } = c.base!;
  return join(
    `为 ${issueOf(c)} 准备起始分支。这一步只合并，不做 Issue 里的事。`,
    [
      "## 合并要求",
      `- 前置分支 ${unmerged.map((b) => `\`origin/${b}\``).join("、")} 与 \`origin/${target}\` 有冲突，尚未合入。`,
      `- 先用 \`${c.words.cli}\` 读 Issue 正文和评论（可能写了冲突取舍，以最新人工答复为准）；${IGNORED}`,
      `- 在当前分支先合并 \`origin/${target}\`，再逐个合并前置分支，保留各自功能并跑测试。`,
      `- 确认合并正确后推送：\`git push origin HEAD:${target}\`（不要强制推送）。`,
      `- 没把握解决对就不要推送，用 \`question\` 结束，说明里列出冲突的分支和文件。`,
    ].join("\n"),
    WRITER_RESULT,
  );
}

const CAUSES: Record<ReworkCause, (c: PromptContext) => string> = {
  review: () => "独立审核发现了问题。先读最新一轮审核意见。",
  ci: () => "CI 失败了。看失败的检查和日志，找到原因再改，并在本地验证。",
  conflict: (c) => `和 \`${c.snapshot.base ?? c.trunk}\` 有冲突。先 \`git fetch\`，再把 \`origin/${c.snapshot.base ?? c.trunk}\` 合进当前分支解决。没把握就用 \`question\` 结束。`,
  feedback: () => "有新的人工评论，读评论和未解决的讨论并处理。",
};

export function reworkPrompt(c: PromptContext, o: { cause: ReworkCause; attempt: number }, template = DEFAULT_PROMPTS.rework): string {
  return join(
    custom(c, template, `处理 ${prOf(c)}：${CAUSES[o.cause](c)}`),
    !c.resuming && o.attempt > 1 && `## 升级重做\n- 这个 ${c.words.pr} 已改过仍未通过：先看完历次审核意见、回复和修复提交，再判断原方案是否成立，不成立可以重做。`,
    reworkRules(c.snapshot.branch),
  );
}

export function reviewPrompt(c: PromptContext, o: { head: string; recheck: boolean | "declined" | "updated"; stacked: boolean; priorReview?: boolean; deltaFrom?: string; unavailable?: boolean }, template = DEFAULT_PROMPTS.review): string {
  const base = `origin/${c.snapshot.base ?? c.trunk}`;
  const targetItems = [
    `- 待审提交：\`${o.head}\`（工作区已停在此提交）`,
    !o.recheck && (o.deltaFrom
      ? `- 增量再审：上次审核提交为 \`${o.deltaFrom}\`。只检查以下增量及其引入的回归。可阅读关联代码判断影响，不重新审核未受影响的代码，不把与增量无关的旧问题列为阻塞项。\n- 差异范围：\`git diff ${o.deltaFrom} ${o.head}\``
      : `- 全量审核${o.unavailable ? "（上次提交不可用或历史已改写，无法可靠比较增量）" : ""}。差异范围：\`git diff ${base}...${o.head}\``),
    `- 关联需求：${c.snapshot.task.issue ? `Issue #${number(c)}` : `${c.words.pr} 正文`}`,
    o.stacked && `- 叠层说明：目标分支包含未合并前置，不审前置自身改动，但解冲突产生的合并提交需一起审。`,
    o.recheck === "updated"
      ? `- 复审说明：代码未变，但处理会话已回复完成（例如更新了 ${c.words.pr} 说明或其他非代码项）；读最新 ${c.words.pr} 说明、上一轮审核意见与回应，只核对上一轮问题是否已解决，不找新问题。`
      : o.recheck
        ? `- 复审说明：代码未变，改代码会话回应无需修改；读上一轮审核意见与回应，只核对上一轮问题是否被合理回应，不找新问题。`
        : o.priorReview && `- 再审说明：先读上一轮审核意见和回应，逐条核对阻塞问题是否已修好。`,
  ].filter(Boolean);
  return join(
    custom(c, template, `审核 ${prOf(c)}。`),
    `## 审核对象\n${targetItems.join("\n")}`,
    reviewRules(o.head),
  );
}

export function verdictPrompt(head: string): string {
  return `你上一轮没有按格式给出审核结论，可能中途被中断了。如果还没审完，在当前进度上继续完成；如果已经审完，把意见和结论按格式再发一次。\n\n${verdictFormat(head)}`;
}

export function resultPrompt(): string {
  return `你上一轮没有按格式给出结果，可能中途被中断了。请检查当前进度：如果还没做完，接着完成并提交推送（开发任务请确认已创建 PR）；如果已经做完或卡住了，直接按格式回复说明和结果。\n\n${WRITER_RESULT}`;
}

export function retryRunPrompt(): string {
  return `上一轮运行异常中断了。请检查当前工作区进度，接着完成这次定时任务；不要从头重复已经完成的步骤。如果已经做完或确实无法继续，按格式回复说明和结果。\n\n${WRITER_RESULT}`;
}

export function tidyPrompt(c: PromptContext): string {
  return join(
    `工作区里还有未提交或未推送的内容。`,
    `## 收尾要求\n- 属于当前任务的，提交并推送到 \`${c.snapshot.branch}\`；临时文件清理掉。\n- 推送失败就用 \`question\` 结束，说明里写明原因。`,
    WRITER_RESULT,
  );
}

export function triagePrompt(o: { repo: string; issues: number[]; batch: boolean; trunk: string; cli: string }, template = DEFAULT_TRIAGE_PROMPT): string {
  const task = `对 ${o.repo} 的 Issue ${o.issues.map((n) => "#" + n).join("、")} 做自动 Bug 分诊。`;
  return join(
    template.includes("{{task}}") ? "" : task,
    fillTriage(template, {
      task,
      repo: o.repo,
      issue: o.issues.join(", "),
      trunk: o.trunk,
    }),
    triageRules(o.cli, o.batch),
  );
}

export function triageFormatPrompt(issues: number[], batch: boolean): string {
  return `仅补充以下尚无有效结论的 Issue：${issues.map((n) => "#" + n).join("、")}。请完成核查并按格式给出结论。\n\n${triageFormat(batch)}`;
}
