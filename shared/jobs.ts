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
    prompt: `/poteto-mode 对 {{repo}} 做一次高信噪比 QA 巡检，只建高价值 Bug Issue，不改产品代码，不开 PR。

总原则：**宁漏勿滥，大多数日子建 0 张 Issue 是正常且理想的结果**。你的目标不是证明自己找出了问题，而是只上报“研发看到后会立刻想修或明确排期”的真实缺陷。

1. 历史拒修校准：先查看近期带 \`auto:bug-skipped\` 标签或以“不做（not planned）”关闭的 Bug / \`auto:qa\` Issue，记住团队明确不修的类型，同类问题直接忽略。
2. 真实用户主路径验证：按项目的验证技能（没有就按 README）启动真实环境，**只沿真实用户的高频核心流程操作**，不要做无意义的边界轰炸或恶意篡改输入；若最近一次定时测试或 CI 有失败，一并核对。
3. 变更回归检查：{{changes}} 只检查新提交是否引入了明显的行为回归、状态/数据错乱、权限遗漏或主流程报错，不要做代码风格审查，也不要为了证明代码可疑而构造现实中极少出现的触发前提。没有新提交就跳过。
4. 建单前逐条按三档判断，不达标立刻丢弃：
   - **高优先级缺陷（\`p0\` / \`p1\`）**：按 \`git show origin/{{trunk}}:REVIEW.md\` 的阻塞标准判断；没有该文件时，必须满足以下之一：越权或安全漏洞、数据丢失或损坏、正常用户操作直接崩溃/报错、核心主流程无法完成、或明确违背文档/需求承诺的主功能回归。
   - **明确体验问题（仅可标 \`p2\`，严禁标 \`p0\`）**：有明确依据（如偏离设计稿或设计规范）且肉眼可复现的视觉错位、遮挡、配色、关键文案错误或影响观感的加载闪烁，可建单标 \`p2\` 交由分诊转人工拍板。
   - **直接丢弃（一律不建单）**：
     - 仅靠极端非正常操作（高频连点、手动拼接非法 URL/参数、异常极端缩放窗口、手动改本地存储）才触发的边缘问题；
     - 无实际业务后果与用户可感知影响的控制台 warning、日志噪音或纯理论竞态猜测；
     - 无设计稿/规范依据的主观审美挑刺，或界面/文档已说明的产品取舍；
     - 影响极微但改动面大、修复性价比明显偏低的问题。
5. 建单约束：最多建 **3** 张（仅 \`p0\` 崩溃/数据损坏/安全漏洞不受此限）；没有符合条件的就 1 张都不建，严禁打 \`auto:queued\`。
   - 正文按仓库 Issue 规范写，且必须包含四项：**触发条件（正常用户如何遇到）**、**实际后果**、**最小复现步骤与实测证据**、**影响范围判断**。写不清任一项就丢弃。
   - 标签打 \`bug\`、优先级（\`p0\`/\`p1\`/\`p2\`）和 \`auto:qa\`。

最后的说明里，按“丢弃原因”简短列出被过滤掉的候选（每条一行）。`,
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
