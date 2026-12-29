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
  return join(
    custom(c, template, c.resuming
      ? `人已经处理了 ${issueOf(c)}，在原来的进度上继续完成，不要重新开始。`
      : `完成 ${issueOf(c)}。分支 \`${branch}\` 上如果已有提交，是之前的进度，在它的基础上继续。`),
    upstream.length > 0 && `前置 ${upstream.map((u) => `#${u.number}`).join("、")} 的代码已经在当前分支里，现在就可以开工，不用等它们合并。`,
    devRules({ branch, target: c.base?.target ?? c.trunk, issue: number(c)!, ...c.words }),
  );
}

export function basePrompt(c: PromptContext): string {
  const { target, unmerged } = c.base!;
  return join(
    `为 ${issueOf(c)} 准备起始分支。这一步只合并，不做 Issue 里的事。`,
    `前置分支 ${unmerged.map((b) => `\`origin/${b}\``).join("、")} 和 \`origin/${target}\` 有冲突，还没合进去。`,
    `先用 \`${c.words.cli}\` 读 Issue 正文和评论，里面可能写了冲突怎么取舍，以最新的人工答复为准。${IGNORED}`,
    `1. 在当前分支上先合并 \`origin/${target}\`，再逐个合并上面的分支，保留各自的功能，跑一遍测试。\n2. 推送：\`git push origin HEAD:${target}\`。不要用强制推送。\n3. 没把握解决对，就不要推送，用 \`question\` 结束，说明里列出冲突的分支和文件。`,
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
    !c.resuming && o.attempt > 1 && `这个 ${c.words.pr} 已经改过，仍没通过。先看完历次审核意见、回复和修复提交，再判断原来的方案是否成立，不成立可以重做。`,
    reworkRules(c.snapshot.branch),
  );
}

export function reviewPrompt(c: PromptContext, o: { head: string; recheck: boolean; stacked: boolean }, template = DEFAULT_PROMPTS.review): string {
  const base = `origin/${c.snapshot.base ?? c.trunk}`;
  return join(
    custom(c, template, `审核 ${prOf(c)}。`),
    `- 待审提交：\`${o.head}\`，工作区已经停在这里\n- 差异：\`git diff ${base}...${o.head}\`\n- 需求：${c.snapshot.task.issue ? `Issue #${number(c)}` : `${c.words.pr} 正文`}`,
    o.stacked && `目标分支里包含还没合并的前置，不用审前置自己的改动，但解决冲突产生的合并提交要一起审。`,
    o.recheck
      ? "这是复审：代码没有变，改代码的会话回应说不用改。读上一轮审核意见和它的回应，只核对上一轮的问题是否被合理回应，不找新问题。"
      : "之前审过的，先核对上一轮的问题有没有修好。不要参考别的审核者对这个提交的结论。",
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
    `工作区里还有没提交或没推送的内容。属于这个任务的，提交并推送到 \`${c.snapshot.branch}\`；临时文件清理掉。推送失败就用 \`question\` 结束，说明里写明原因。`,
    WRITER_RESULT,
  );
}

export function triagePrompt(o: { repo: string; issue: number; trunk: string; cli: string }, template = DEFAULT_TRIAGE_PROMPT): string {
  return join(
    fillTriage(template, {
      task: `对 ${o.repo} 的 Issue #${o.issue} 做自动 Bug 分诊。`,
      repo: o.repo,
      issue: String(o.issue),
      trunk: o.trunk,
    }),
    triageRules(o.cli),
  );
}

export function triageFormatPrompt(): string {
  return `你上一轮没有按格式给出分诊结论，可能中途被中断了。如果还没核查完，请在当前进度上继续完成；如果已经核查完，请按格式输出分诊报告和结论 JSON。\n\n${triageFormat()}`;
}
