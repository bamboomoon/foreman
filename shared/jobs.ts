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
export const jobRules = (o: { branch: string; head: string; trunk: string }) => `## 固定要求
- 这是定时任务，没有人盯着，不要停下来提问。
- 当前工作树停在 \`origin/${o.trunk}\` 的 \`${o.head}\`，分支是 \`${o.branch}\`。只有上面要求改代码时，才提交、推送这个分支并开 PR，PR 不要用草稿。
- 不要合并 PR，不要打 \`auto:queued\` 或 \`auto:pr\`，这两个由人决定。
- 建 Issue 或开 PR 前先查重，开着的和近期关闭的都要看。
- ${IGNORED}

## 结束时
后台任务和子代理都结束、自己启动的服务和临时文件都清理后，再结束会话。
最后一条回复用 Markdown 写这次做了什么、有什么结果，附上建的 Issue 和 PR 链接。最后一行只放结果，二选一：
- \`{"result":"finished"}\`：做完了，没有发现问题也算。
- \`{"result":"question"}\`：没能做完，要人处理。说明写卡在哪里。`;

type Template = Pick<Job, "id" | "name" | "days" | "time" | "skipUnchanged" | "prompt">;

export const JOB_TEMPLATES: Template[] = [
  {
    id: "qa",
    name: "每日 QA",
    days: EVERY_DAY,
    time: "03:00",
    skipUnchanged: true,
    prompt: `/poteto-mode 对 {{repo}} 做一次 QA 巡检，只建 Issue，不改产品代码，不开 PR。

1. 用户视角：按项目的验证技能（没有就按 README）启动真实环境，逐项操作找 bug；最近一次定时测试或 CI 有失败的，一起核对。
2. 代码视角：{{changes}} 审查其中的新提交，只保留实际运行或复现证明了的缺陷，不要风格、命名和臆测。没有新提交就跳过这一步。
3. 建单前逐条判断，不过就丢弃：
   - 能复现只说明现象存在，不说明是缺陷。按 \`git show origin/{{trunk}}:REVIEW.md\` 里的阻塞标准判断；没有这个文件，就看是否越权、损坏或丢失数据、运行时报错，或者让正常用户完不成主要操作。
   - 界面或文档已经说明的行为是产品取舍。
   - 先看近期以“不做”关闭的 \`auto:qa\` Issue，理由相同的视为已经拒绝。
   - 写不出违背了哪条约定、正常用户怎么触发的，丢弃。
4. 为通过判断的缺陷建 Issue：最多 5 张，最严重的一级（p0）不受限制；没有就不建，不凑数。正文按仓库的 Issue 规范写，附上能复核的证据。标签打 \`bug\`、优先级和 \`auto:qa\`。

最后的说明里，给每条丢弃的候选写一行理由。`,
  },
  {
    id: "review-rules",
    name: "整理审核规则",
    days: [0],
    time: "03:00",
    skipUnchanged: true,
    prompt: `/poteto-mode 回顾 {{repo}} 从 {{since}} 到现在合并的 PR，把反复出现的问题变成检查或审核规则。只改 \`REVIEW.md\`，不改别的文件。

先看有没有还开着的、标题以“整理审核规则”开头的 PR，有就直接结束，等它处理完。

1. 逐个读这段时间合并的 PR 的审核意见、作者回复和人工评论。再找出这段时间的回滚，以及修复 \`bug\`、\`auto:qa\` Issue 的 PR：它们是合并后才暴露的问题，追到引入它的 PR，看当时审核为什么没拦住。
2. 只保留被采纳修复、经人确认或合并后才暴露的问题，而且在两个以上 PR 里出现过，或者后果严重（越权、丢失或损坏数据、并发）。同一个 PR 里反复出现的只算一次。
3. 能用 lint、测试或 CI 脚本拦住的，每条建一张 Issue 作为建议，写明要拦什么、怎么查、来自哪些 PR，不写进规则。
4. 拦不住的才写进 \`REVIEW.md\`，每条一行：审核时留意什么、为什么。和已有的合并去重，已经被自动检查覆盖的删掉，总数不超过 25 条。
5. 规则有改动就向 \`{{trunk}}\` 开一个 PR，标题以“整理审核规则”开头，正文写明每条改动来自哪些 PR。没有改动就不开。`,
  },
  {
    id: "verify-skill",
    name: "维护验证技能",
    days: [6],
    time: "03:00",
    skipUnchanged: true,
    prompt: `/maintain-verification-skill 核对 {{repo}} 的验证技能和现在的代码是否一致。

先看有没有还开着的、标题以“维护验证技能”开头的 PR，有就直接结束，等它处理完。

1. 按技能的流程逐项实际运行核对。
2. 有出入就修正，向 \`{{trunk}}\` 开一个 PR，标题以“维护验证技能”开头，附上实际运行的输出。
3. 确认是产品缺陷的，查重后建 Issue，标签打 \`bug\` 和 \`auto:qa\`。`,
  },
];
export const BLANK_TEMPLATE: Template = { id: "job", name: "新任务", days: EVERY_DAY, time: "03:00", skipUnchanged: false, prompt: "/poteto-mode " };
