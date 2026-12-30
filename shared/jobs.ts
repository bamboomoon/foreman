/** 定时任务：时间怎么算、提示词怎么填、现成的模板。后台和界面共用。 */
import type { Job } from "./settings.ts";
import { IGNORED } from "./prompts.ts";

export type Schedule = Pick<Job, "days" | "time" | "timezone">;

export const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];
const DAY_NAMES = ["日", "一", "二", "三", "四", "五", "六"];
const DAY = 86_400_000;

export function validTimezone(name: string): boolean {
  try {
    new Intl.DateTimeFormat("en", { timeZone: name });
    return true;
  } catch {
    return false;
  }
}

/** 建一个要花不少时间，留着用 */
const clocks = new Map<string, Intl.DateTimeFormat>();

/** 那个时区的钟表时间，当成 UTC 表示 */
function wallClock(at: number, timezone: string): number {
  let format = clocks.get(timezone);
  if (!format) clocks.set(timezone, (format = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" })));
  const parts = format.formatToParts(at);
  const n = (type: string) => Number(parts.find((p) => p.type === type)!.value);
  return Date.UTC(n("year"), n("month") - 1, n("day"), n("hour"), n("minute"), n("second"));
}

function fromWallClock(wall: number, timezone: string): number {
  const guess = wall - (wallClock(wall, timezone) - wall);
  // 夏令时切换前后，第一次用的时差可能不对
  return wall - (wallClock(guess, timezone) - guess);
}

/** now 前后一周多里所有该跑的时间，从早到晚 */
function slotsAround({ days, time, timezone }: Schedule, now: number): number[] {
  const [hour, minute] = time.split(":").map(Number) as [number, number];
  const today = Math.floor(wallClock(now, timezone) / DAY) * DAY;
  return Array.from({ length: 17 }, (_, i) => today + (i - 8) * DAY)
    .filter((day) => days.includes(new Date(day).getUTCDay()))
    .map((day) => fromWallClock(day + (hour * 60 + minute) * 60_000, timezone));
}

/** 最近一个已经到了的时间 */
export const latestSlot = (s: Schedule, now: number): number | undefined => slotsAround(s, now).findLast((t) => t <= now);
export const nextSlot = (s: Schedule, now: number): number | undefined => slotsAround(s, now).find((t) => t > now);

export function scheduleText({ days, time }: Schedule): string {
  if (days.length === 7) return `每天 ${time}`;
  return `每周${[...days].sort((a, b) => (a || 7) - (b || 7)).map((d) => DAY_NAMES[d]).join("、")} ${time}`;
}

export const JOB_PLACEHOLDERS = {
  repo: "仓库，owner/name",
  trunk: "基准分支",
  head: "这次检查的提交，就是基准分支的最新提交",
  changes: "上次正常跑完之后有哪些新提交，由程序写好的一句话",
  since: "上次正常跑完那次的开始时间（UTC）；第一次是 7 天前",
  branch: "这次的工作分支",
} as const;
type JobPlaceholder = keyof typeof JOB_PLACEHOLDERS;

const PATTERN = /\{\{\s*([^{}]*?)\s*\}\}/g;
export const unknownJobPlaceholders = (text: string) => [...text.matchAll(PATTERN)].map((m) => m[1]!).filter((name) => !Object.hasOwn(JOB_PLACEHOLDERS, name));
export const fillJob = (text: string, values: Record<JobPlaceholder, string>) =>
  text.replace(PATTERN, (whole, name: string) => (Object.hasOwn(values, name) ? values[name as JobPlaceholder] : whole)).trim();

/** 程序追加在后面的固定要求 */
export const jobRules = (o: { branch: string; head: string; trunk: string }) => `## 运行要求
- 这是定时任务，无人值守，不要停下来提问。
- 工作树停在 \`origin/${o.trunk}\` 的 \`${o.head}\`，分支为 \`${o.branch}\`；仅当上方任务要求改代码时才提交、推送并开正式 PR（不要用草稿）。
- 不要合并 PR，不要打 \`auto:queued\` 或 \`auto:pr\`。
- 建 Issue 或开 PR 前先查重（开着的和近期关闭的都要看）。
- ${IGNORED}

## 结束时
- 后台任务和子代理都结束、自己启动的服务和临时文件都清理后，再结束会话。
- 最后一条回复先用 Markdown 写执行结果并附上新建的 Issue/PR 链接，最后一行只放结果 JSON，二选一：
  - \`{"result":"finished"}\`：做完了（未发现问题也算）。
  - \`{"result":"question"}\`：没能做完，需要人处理，说明写卡在哪里。`;

type Template = Pick<Job, "id" | "name" | "days" | "time" | "skipUnchanged" | "prompt">;

export const JOB_TEMPLATES: Template[] = [
  {
    id: "qa",
    name: "每日 QA",
    days: EVERY_DAY,
    time: "03:00",
    skipUnchanged: true,
    prompt: `/poteto-mode 对 {{repo}} 做一次高信噪比 QA 巡检，只建高价值 Bug Issue，不改产品代码，不开 PR。

## 总原则
- **宁漏勿滥**：大多数日子建 0 张 Issue 是正常且理想的结果，只上报“研发看到后会立刻想修或明确排期”的真实缺陷。

## 巡检步骤
- **历史拒修校准**：先看近期带 \`auto:bug-skipped\` 或以“不做（not planned）”关闭的 Bug / \`auto:qa\` Issue，同类问题直接忽略。
- **主路径验证**：按项目验证技能（没有就按 README）启动真实环境，只沿真实用户高频核心流程操作，不做边界轰炸或恶意篡改输入；若近期定时测试或 CI 有失败，一并核对。
- **变更回归**：{{changes}} 只查新提交是否引入明显回归、状态/数据错乱、权限遗漏或主流程报错，不做代码风格审查，不构造极少出现的触发前提；无新提交则跳过。

## 建单标准
- **高优缺陷（\`p0\` / \`p1\`）**：按 \`git show origin/{{trunk}}:REVIEW.md\` 阻塞标准判断；无该文件时须满足越权/安全漏洞、数据丢失或损坏、正常操作崩溃/报错、核心流程不可用或主功能回归之一。
- **明确体验问题（仅可标 \`p2\`，严禁标 \`p0\`）**：有设计稿/规范依据且肉眼可复现的视觉错位、遮挡、配色、关键文案错误或加载闪烁。
- **直接丢弃（不建单）**：极端非正常操作触发；无业务后果的 warning/日志噪音/纯理论竞态；无依据的主观审美或已说明的产品取舍；极微影响高改动成本。

## 建单约束
- 最多建 **3** 张（\`p0\` 崩溃/数据损坏/安全漏洞不受限）；无达标项则 0 张，严禁打 \`auto:queued\`。
- 正文按仓库 Issue 规范写，须包含：**触发条件**、**实际后果**、**最小复现步骤与实测证据**、**影响范围判断**，缺任一项即丢弃。
- 标签打 \`bug\`、优先级（\`p0\`/\`p1\`/\`p2\`）和 \`auto:qa\`。
- 最后的说明里，按“丢弃原因”简短列出被过滤掉的候选（每条一行）。`,
  },
  {
    id: "review-rules",
    name: "整理审核规则",
    days: [0],
    time: "03:00",
    skipUnchanged: true,
    prompt: `回顾 {{repo}} 从 {{since}} 到现在合并的 PR，把反复出现的问题沉淀为检查或审核规则。只改 \`REVIEW.md\`，不改别的文件。

## 执行步骤
- 先检查是否存在仍开着、标题以“整理审核规则”开头的 PR；若有则直接结束。
- 读这段时间合并 PR 的审核意见、作者回复、人工评论，以及回滚与修复 \`bug\` / \`auto:qa\` 的 PR，追到引入问题的 PR 分析当时审核为何未拦住。
- 只保留被采纳修复、经人确认或合并后暴露的问题，且满足“在 2 个以上 PR 出现”或“后果严重（越权、数据丢失/损坏、并发）”；同一 PR 内重复只计一次。
- 能用 lint、测试或 CI 脚本拦住的，每条建一张建议 Issue（写明拦什么、怎么查、来源 PR），不写入 \`REVIEW.md\`。
- 自动检查拦不住的才写入 \`REVIEW.md\`（每条一行：留意什么、为什么），与已有条目去重并删除已被自动检查覆盖的条目，总数不超过 25 条。
- 有改动则向 \`{{trunk}}\` 开 PR（标题以“整理审核规则”开头，正文注明每条来源 PR）；无改动不开 PR。`,
  },
  {
    id: "verify-skill",
    name: "维护验证技能",
    days: [6],
    time: "03:00",
    skipUnchanged: true,
    prompt: `/maintain-verification-skill

## 执行步骤
- 先检查是否存在仍开着、标题以“维护验证技能”开头的 PR；若有则直接结束。
- 按技能流程逐项实际运行核对。
- 有出入就修正，向 \`{{trunk}}\` 开 PR（标题以“维护验证技能”开头，附实际运行输出）。
- 确认是产品缺陷的，查重后建 Issue，标签打 \`bug\` 和 \`auto:qa\`。`,
  },
];
export const BLANK_TEMPLATE: Template = { id: "job", name: "新任务", days: EVERY_DAY, time: "03:00", skipUnchanged: false, prompt: "/poteto-mode " };
