/** 本机记录：只记平台和编程工具里都查不到的。丢了也能接着做，见架构文档第 7 节。 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

const time = z.number();
const base = z.object({
  target: z.string(),
  heads: z.array(z.object({ branch: z.string(), commit: z.string() })),
  ready: z.boolean(),
});
const run = z.object({ job: z.string(), name: z.string(), issue: z.number(), slot: time, head: z.string(), timeout: time });
const member = z.object({ issue: z.number(), title: z.string(), triggerAt: time });
const triage = member.extend({ head: z.string(), timeout: time, others: z.array(member).max(19).optional() });

const place = z.object({
  project: z.string(),
  branch: z.string(),
  /** 工具里的工作区；正要建、还没建好时没有 */
  id: z.string().optional(),
  /** 一张单的工作区 */
  ref: z.string().optional(),
  base: base.optional(),
  /** 定时任务的工作区 */
  run: run.optional(),
  /** 定时任务上次失败保留的工作区，下一次启动新运行前若干净则自动清理 */
  failedRun: z.object({ job: z.string(), slot: time, sessionId: z.string().optional() }).optional(),
  /** Bug 自动分诊的工作区 */
  triage: triage.optional(),
  /** Bug 自动分诊上次失败保留的工作区，下次启动新分诊前若干净则自动清理 */
  failedTriage: z.object({ issue: z.number(), triggerAt: time, sessionId: z.string().optional() }).optional(),
});
const session = z.object({
  /** 程序派的第一件活 */
  key: z.string().optional(),
  stopAt: time.optional(),
  pausedAt: time.optional(),
  chosenAt: time.optional(),
  discarded: z.boolean().optional(),
});
const schema = z.object({
  version: z.literal(1),
  /** 已经找过旧工作区的项目 */
  scanned: z.array(z.string()),
  places: z.array(place),
  sessions: z.record(z.string(), session),
  /** 派过的活，按消息编号记；派之前就写，确认发出后补记会话编号 */
  sent: z.record(z.string(), z.object({ account: z.string().optional(), fallback: z.enum(["quota", "failed"]).optional(), session: z.string().optional() })),
  /** 单独暂停的单子，按 `${repo}/${ref}` 记下当时的认领轮次 */
  paused: z.record(z.string(), z.number()).default({}),
  /** 人手动清除过的账号限额冷却时间，忽略早于该时间的旧限额报错 */
  quotaCleared: z.record(z.string(), z.number()).default({}),
});

export type PlaceRecord = z.infer<typeof place>;
export type BaseRecord = z.infer<typeof base>;
export type SessionRecord = z.infer<typeof session>;
type Data = z.infer<typeof schema>;

export class Records {
  private readonly dir: string;
  private readonly file: string;
  readonly data: Data;

  constructor(dataDir: string, log: (message: string) => void) {
    this.dir = dataDir;
    this.file = join(dataDir, "records.json");
    this.data = this.load(log);
  }

  save(): void {
    mkdirSync(this.dir, { recursive: true });
    // 先写到旁边再换上，写到一半崩溃也不会坏
    writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2));
    renameSync(`${this.file}.tmp`, this.file);
  }

  session(id: string): SessionRecord {
    return this.data.sessions[id] ?? {};
  }

  setSession(id: string, change: SessionRecord): void {
    this.data.sessions[id] = { ...this.session(id), ...change };
    this.save();
  }

  pausedRound(key: string): number | undefined {
    return this.data.paused[key];
  }

  setPaused(key: string, round: number | undefined): void {
    if (round === undefined) delete this.data.paused[key];
    else this.data.paused[key] = round;
    this.save();
  }

  quotaClearedAt(account: string): number | undefined {
    return this.data.quotaCleared[account];
  }

  clearQuota(account: string, at: number): void {
    this.data.quotaCleared[account] = at;
    this.save();
  }

  /** 工作区归档后，连同里面的会话一起忘掉；手动删除未完成单子的工作区时可通过 keepPaused 保留单子暂停态 */
  forget(record: PlaceRecord, sessions: string[], sentPrefix: string, options?: { keepPaused?: boolean }): void {
    const at = this.data.places.indexOf(record);
    if (at >= 0) this.data.places.splice(at, 1);
    for (const id of sessions) delete this.data.sessions[id];
    for (const id of Object.keys(this.data.sent)) if (id.startsWith(sentPrefix)) delete this.data.sent[id];
    if (record.ref && !options?.keepPaused) delete this.data.paused[`${record.project}/${record.ref}`];
    this.save();
  }

  private load(log: (message: string) => void): Data {
    const empty: Data = { version: 1, scanned: [], places: [], sessions: {}, sent: {}, paused: {}, quotaCleared: {} };
    let text: string;
    try {
      text = readFileSync(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return empty;
      throw error;
    }
    try {
      return schema.parse(JSON.parse(text));
    } catch {
      renameSync(this.file, `${this.file}.bad`);
      log(`本机记录坏了，已改名为 ${this.file}.bad，从会话记录里重新认`);
      return empty;
    }
  }
}
