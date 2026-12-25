/** 界面要显示的东西。现在是示例数据，接上后台后从那里来。 */
export type Group = "attention" | "working" | "queued" | "done";
export const GROUPS: Record<Group, string> = { attention: "待你处理", working: "进行中", queued: "排队", done: "可以合并" };

export type StepState = "done" | "now" | "stopped" | "todo";
export const STEPS = ["开发", "CI", "审核", "可以合并"] as const;

export type EventKind = "claim" | "dev" | "ci" | "pass" | "reject" | "ask" | "done";
export interface Event { at: string; kind: EventKind; title: string; text: string; /** 完整的回复，点开看 */ report?: string }
export type Action = "release" | "stop" | "close" | "unqueue" | "reopen";

export interface Ticket {
  id: string;
  repo: string;
  number: number;
  title: string;
  group: Group;
  /** 一句话说明现在怎么样 */
  status: string;
  time: string;
  machine?: string;
  pr?: number;
  steps: { state: StepState; note: string }[];
  /** 停下时要人决定的事 */
  ask?: string;
  /** 可以合并时，有没有要先合并的 */
  mergeAfter?: number;
  events: Event[];
  actions: Action[];
}

const steps = (...all: [StepState, string][]) => all.map(([state, note]) => ({ state, note }));
const waiting = steps(["todo", ""], ["todo", ""], ["todo", ""], ["todo", ""]);
const passed = steps(["done", "22 分钟"], ["done", "通过"], ["done", "2/2 通过"], ["now", "等你合并"]);

export const TICKETS: Ticket[] = [
  {
    id: "web/128", repo: "web", number: 128, title: "结算页支持优惠券叠加", group: "attention", status: "有问题要你决定", time: "12 分钟", machine: "本机",
    steps: steps(["stopped", "等你答复"], ["todo", ""], ["todo", ""], ["todo", ""]),
    ask: "满减券和折扣券同时使用时，先减后折还是先折后减？两种结果差 3 到 20 元，Issue 里没有写。",
    events: [
      { at: "14:02", kind: "ask", title: "停下来问你", text: "两种券的先后顺序没有写明", report: "我读了 Issue 和现有的价格计算。满减在 calcDiscount 里先算，折扣在 applyCoupon 里后算，但那是按只用一张券写的。叠加后两种顺序结果不同，需要你定。" },
      { at: "13:41", kind: "claim", title: "开始开发", text: "Sonnet，从 main 建了工作树" },
    ],
    actions: ["release", "close"],
  },
  {
    id: "api/74", repo: "api", number: 74, title: "导出接口超过 5 万行会超时", group: "attention", status: "审核 4 次没通过", time: "1 小时", machine: "本机", pr: 79,
    steps: steps(["done", "18 分钟"], ["done", "通过"], ["stopped", "返工 4/4"], ["todo", ""]),
    ask: "审核者认为分页游标在并发写入时会漏数据，改了 4 次都没解决。要不要换成快照导出？",
    events: [
      { at: "13:10", kind: "reject", title: "Opus 审核不过", text: "游标会漏掉同一毫秒写入的行", report: "两行的 created_at 相同时，下一页从大于这个时间的行开始，会跳过第二行。用时间加编号做游标能解决排序，但导出途中新写入的行仍可能漏掉。" },
      { at: "12:52", kind: "dev", title: "第 4 次返工", text: "新会话，改用时间加编号做游标" },
      { at: "12:30", kind: "reject", title: "Opus 审核不过", text: "没有覆盖并发写入的测试" },
      { at: "11:48", kind: "dev", title: "开发完成", text: "Sonnet，开了 PR #79" },
    ],
    actions: ["release", "stop"],
  },
  {
    id: "web/131", repo: "web", number: 131, title: "登录失败时提示剩余次数", group: "working", status: "审核 1/2，Opus 正在看", time: "26 分钟", machine: "本机", pr: 132,
    steps: steps(["done", "14 分钟"], ["done", "通过"], ["now", "1/2"], ["todo", ""]),
    events: [
      { at: "14:09", kind: "claim", title: "Opus 正在审核", text: "已经 5 分钟" },
      { at: "14:08", kind: "pass", title: "Sonnet 审核通过", text: "没有必须修改的问题", report: "核对了 Issue 的三条验收条件，都满足。可选建议：剩余次数为 1 时可以加一句会被锁定多久。" },
      { at: "14:01", kind: "ci", title: "CI 通过", text: "3 项检查" },
      { at: "13:58", kind: "dev", title: "开发完成", text: "Sonnet，开了 PR #132" },
    ],
    actions: ["release", "stop"],
  },
  {
    id: "api/80", repo: "api", number: 80, title: "订单列表按门店筛选", group: "working", status: "正在开发", time: "8 分钟", machine: "本机",
    steps: steps(["now", "8 分钟"], ["todo", ""], ["todo", ""], ["todo", ""]),
    events: [{ at: "14:05", kind: "claim", title: "开始开发", text: "Sonnet，从 main 建了工作树" }],
    actions: ["release", "close"],
  },
  { id: "web/133", repo: "web", number: 133, title: "搜索结果支持按销量排序", group: "queued", status: "等名额", time: "40 分钟", steps: waiting, events: [], actions: ["unqueue"] },
  { id: "web/134", repo: "web", number: 134, title: "搜索结果页加筛选条件", group: "queued", status: "等 #133 做完", time: "40 分钟", steps: waiting, events: [], actions: ["unqueue"] },
  { id: "api/82", repo: "api", number: 82, title: "清理过期的导出文件", group: "queued", status: "等名额", time: "25 分钟", steps: waiting, events: [], actions: ["unqueue"] },
  {
    id: "web/117", repo: "web", number: 117, title: "图片组件统一尺寸", group: "done", status: "现在就能合并", time: "10:32", machine: "本机", pr: 118, steps: passed,
    events: [{ at: "10:32", kind: "done", title: "全部通过", text: "CI 和两个审核者都通过" }, { at: "09:50", kind: "claim", title: "开始开发", text: "Sonnet，从 main 建了工作树" }],
    actions: ["reopen"],
  },
  {
    id: "web/119", repo: "web", number: 119, title: "商品图加载失败时显示占位图", group: "done", status: "先合并 #117", time: "11:20", machine: "本机", pr: 121, steps: passed, mergeAfter: 117,
    events: [{ at: "11:20", kind: "done", title: "全部通过", text: "CI 和两个审核者都通过" }, { at: "10:58", kind: "dev", title: "第 1 次返工", text: "补上了断网时的处理" }],
    actions: ["reopen"],
  },
];

export const ACTIONS: Record<Action, { label: string; confirm?: string }> = {
  release: { label: "换一台机器做", confirm: "这台机器停手，等另一台机器接着做。没有别的机器时会一直等着。" },
  stop: { label: "停手", confirm: "Foreman 不再管这个 PR，会话会停掉，代码和 PR 都留着。" },
  close: { label: "不做了", confirm: "会关闭这张 Issue，并停掉会话。" },
  unqueue: { label: "取消排队" },
  reopen: { label: "重新处理", confirm: "重新接手这个 PR，处理新评论、冲突和新提交，次数从零算。想让它改什么，先在 PR 上评论。" },
};
