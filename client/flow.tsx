/** 开发流程的设置：改的是草稿，点保存才写进设置 Issue */
import { SettingsAction, SettingsCard, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { teamSchema, type Team } from "../shared/settings.ts";
import { AgentPicker } from "./agent.tsx";
import { Button, errorsOf, Note, num, NumberField, PageTitle, Row, SaveBar, TextField, type Commit } from "./parts.tsx";
import { PromptEditor } from "./prompt.tsx";
import { ReworkRows } from "./rework.tsx";

/** 开发流程：从 Issue 到可以合并的 PR */
export function FlowForm({ saved, commit, back, backLabel }: { saved: Team; commit: Commit; back(): void; backLabel: string }) {
  const [draft, setDraft] = useState(saved);
  const checked = teamSchema.safeParse(draft);
  const errors = errorsOf(checked);
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);

  const set = (change: Partial<Team>) => setDraft((d) => ({ ...d, ...change }));
  const { dev, reviewers, rework } = draft;
  const setRework = (change: Partial<Team["rework"]>) => set({ rework: { ...rework, ...change } });
  const setReviewer = (at: number, change: Partial<Team["reviewers"][number]>) => set({ reviewers: replaceAt(reviewers, at, { ...reviewers[at]!, ...change }) });
  const errorIn = (prefix: string) => (field: string) => errors.get(`${prefix}.${field}`);

  const addReviewer = () => {
    const last = reviewers.at(-1);
    let n = reviewers.length + 1;
    while (reviewers.some((r) => r.id === `reviewer-${n}`)) n++;
    const { model, thinking, mode } = last ?? dev;
    set({ reviewers: [...reviewers, { id: `reviewer-${n}`, model, ...(thinking && { thinking }), ...(mode && { mode }), timeoutMinutes: last?.timeoutMinutes ?? 60 }] });
  };

  const bar = <SaveBar changed={changed} valid={checked.success} save={async () => {
    const stored = checked.success ? await commit(checked.data) : undefined;
    if (stored) setDraft(stored);
  }} discard={() => setDraft(saved)} />;

  return (
    <>
      <PageTitle title="开发流程" back={back} backLabel={backLabel} locked={changed} />
      <Note>给 Issue 打上 auto:queued 就开始：开发、等 CI、审核、不过就返工，直到 PR 可以合并。保存后全队的机器下一轮生效，正在跑的会话不受影响。</Note>
      {bar}
      <SettingsSection title="基本">
        <SettingsCard>
          <TextField label="基准分支" hint="PR 最后合入的分支，定时任务也从它开始" value={draft.trunk} onChange={(trunk) => set({ trunk })} error={errors.get("trunk")} />
          <NumberField label="失败重试" hint="会话崩溃或审核没给结论时，再试几次" value={draft.retries} onChange={(v) => set({ retries: num(v) })} error={errors.get("retries")} />
          <SettingsSwitch label="结束后归档工作区" hint="PR 合并或关闭后归档；有没推送的代码时不归档" value={draft.archive} onValueChange={(archive) => set({ archive })} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="开发">
        <SettingsCard>
          <AgentPicker value={dev} onChange={(agent) => set({ dev: { ...withAgent(dev, agent) } })} errorOf={errorIn("dev")} />
          <NumberField label="超时（分钟）" hint="这么久没有动静就停掉" value={dev.timeoutMinutes} onChange={(v) => set({ dev: { ...dev, timeoutMinutes: num(v) } })} error={errors.get("dev.timeoutMinutes")} />
          <PromptEditor step="dev" value={dev.prompt} onChange={(prompt) => set({ dev: withPrompt(dev, prompt) })} error={errors.get("dev.prompt")} />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="CI 和冲突">
        <SettingsCard>
          <SettingsSwitch label="CI 必须通过" value={draft.requireCi} onValueChange={(requireCi) => set({ requireCi })} />
          {draft.requireCi ? <NumberField label="等 CI 出现（分钟）" hint="过了这么久还没有 CI 就停下" value={draft.ciGraceMinutes} onChange={(v) => set({ ciGraceMinutes: num(v) })} error={errors.get("ciGraceMinutes")} /> : null}
          <SettingsSwitch label="自动解决冲突" hint="关掉后，有冲突就停下等人；要开着“自动修改”才有效" value={draft.fixConflicts} onValueChange={(fixConflicts) => set({ fixConflicts })} />
          {rework.enabled ? <NumberField label="连续几次没修好就停" hint="CI 失败和冲突合在一起数；进了审核或你评论过就重新数" value={draft.fixAttempts} onChange={(v) => set({ fixAttempts: num(v) })} error={errors.get("fixAttempts")} /> : null}
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="审核">
        {reviewers.length ? (
          <SettingsCard>
            <SettingsSwitch label="同时审核" hint="关掉就一个审完再审下一个" value={draft.reviewInParallel} onValueChange={(reviewInParallel) => set({ reviewInParallel })} />
          </SettingsCard>
        ) : <Note>没有审核者，开发完就算完成。</Note>}
        {errors.get("reviewers") ? <Note tone="danger">{errors.get("reviewers")!}</Note> : null}
        {reviewers.map((r, i) => (
          <SettingsCard key={i}>
            <TextField label="审核者" hint="全部通过才算过；改名后按新的审核者算" value={r.id} onChange={(id) => setReviewer(i, { id })} error={errors.get(`reviewers.${i}.id`)} />
            <AgentPicker value={r} onChange={(agent) => set({ reviewers: replaceAt(reviewers, i, withAgent(r, agent)) })} errorOf={errorIn(`reviewers.${i}`)} />
            <NumberField label="超时（分钟）" value={r.timeoutMinutes} onChange={(v) => setReviewer(i, { timeoutMinutes: num(v) })} error={errors.get(`reviewers.${i}.timeoutMinutes`)} />
            <PromptEditor step="review" value={r.prompt} onChange={(prompt) => set({ reviewers: replaceAt(reviewers, i, withPrompt(r, prompt)) })} error={errors.get(`reviewers.${i}.prompt`)} />
            <SettingsAction label="不要这个审核者" actionLabel="删除" onPress={() => set({ reviewers: reviewers.filter((_, at) => at !== i) })} />
          </SettingsCard>
        ))}
        <Row><Button label="添加审核者" onPress={addReviewer} /></Row>
      </SettingsSection>

      <SettingsSection title="修改">
        <SettingsCard>
          <SettingsSwitch label="自动修改" hint="关掉后，审核不过、CI 失败或有冲突就停下，也不处理人工评论" value={rework.enabled} onValueChange={(enabled) => setRework({ enabled })} />
          {rework.enabled ? <ReworkRows rows={rework.rows} onChange={(rows) => setRework({ rows })} agent={agentOf(dev)} errors={errors} /> : null}
          {rework.enabled ? <NumberField label="超时（分钟）" value={rework.timeoutMinutes} onChange={(v) => setRework({ timeoutMinutes: num(v) })} error={errors.get("rework.timeoutMinutes")} /> : null}
          {rework.enabled ? <PromptEditor step="rework" value={rework.prompt} onChange={(prompt) => set({ rework: withPrompt(rework, prompt) })} error={errors.get("rework.prompt")} /> : null}
        </SettingsCard>
      </SettingsSection>
      {bar}
    </>
  );
}

const replaceAt = <T,>(list: T[], at: number, item: T) => list.map((x, i) => (i === at ? item : x));
const agentOf = ({ model, thinking, mode }: Team["dev"]) => ({ model, ...(thinking && { thinking }), ...(mode && { mode }) });
/** 没选的项要去掉，不能留着旧值 */
function withAgent<T extends { model: string; thinking?: string | undefined; mode?: string | undefined }>(from: T, agent: { model: string; thinking?: string | undefined; mode?: string | undefined }): T {
  const { thinking: _t, mode: _m, ...rest } = from;
  return { ...rest, ...agent } as T;
}
function withPrompt<T extends { prompt?: string | undefined }>(from: T, prompt: string | undefined): T {
  const { prompt: _p, ...rest } = from;
  return { ...rest, ...(prompt !== undefined && { prompt }) } as T;
}
