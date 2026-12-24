/** 一个定时任务的设置 */
import { SettingsAction, SettingsCard, SettingsRow, SettingsSection, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text } from "react-native";
import { scheduleText } from "../shared/jobs.ts";
import { teamSchema, type Job, type Team } from "../shared/settings.ts";
import { AgentPicker } from "./agent.tsx";
import { errorsOf, Note, num, NumberField, PageTitle, Row, SaveBar, TextField, useColors, useTask, type Commit } from "./parts.tsx";
import { JobPrompt } from "./prompt.tsx";

const WEEK = [["一", 1], ["二", 2], ["三", 3], ["四", 4], ["五", 5], ["六", 6], ["日", 0]] as const;

export function JobForm({ team, job, isNew, commit, back, backLabel }: { team: Team; job: Job; isNew: boolean; commit: Commit; back(): void; backLabel: string }) {
  const task = useTask();
  const [draft, setDraft] = useState(job);
  const [removing, setRemoving] = useState(false);
  const others = team.jobs.filter((j) => j.id !== job.id);
  const at = isNew ? team.jobs.length : team.jobs.findIndex((j) => j.id === job.id);
  const checked = teamSchema.safeParse({ ...team, jobs: isNew ? [...team.jobs, draft] : team.jobs.map((j) => (j.id === job.id ? draft : j)) });
  const errors = errorsOf(checked);
  const errorOf = (field: string) => errors.get(`jobs.${at}.${field}`);
  const changed = isNew || JSON.stringify(draft) !== JSON.stringify(job);
  const set = (change: Partial<Job>) => setDraft((d) => ({ ...d, ...change }));
  const toggle = (day: number) => set({ days: draft.days.includes(day) ? draft.days.filter((d) => d !== day) : [...draft.days, day].sort() });
  const { model, thinking, mode } = draft;

  const bar = (
    <SaveBar
      changed={changed} valid={checked.success} label={isNew ? "添加" : "保存"} discard={isNew ? back : () => setDraft(job)}
      save={async () => { if (checked.success && (await commit(checked.data))) back(); }}
    />
  );
  return (
    <>
      <PageTitle title={draft.name || "新任务"} back={back} backLabel={backLabel} locked={JSON.stringify(draft) !== JSON.stringify(job)} />
      {bar}
      <SettingsSection title="什么时候跑">
        <SettingsCard>
          <SettingsSwitch label="启用" hint="关掉就是暂停：不再开始新的一次，正在跑的会跑完" value={draft.enabled} onValueChange={(enabled) => set({ enabled })} />
          <TextField label="名字" value={draft.name} onChange={(name) => set({ name })} error={errorOf("name")} />
          <SettingsRow label="星期" hint={draft.days.length ? scheduleText(draft) : "至少选一天"} error={errorOf("days") ?? null}>
            <Row>{WEEK.map(([label, day]) => <Day key={day} label={label} on={draft.days.includes(day)} onPress={() => toggle(day)} />)}</Row>
          </SettingsRow>
          <TextField label="几点" hint={`时区 ${draft.timezone}。到点时没有机器在线，最先上线的会补跑`} width={100} value={draft.time} onChange={(time) => set({ time })} error={errorOf("time") ?? errorOf("timezone")} />
          <SettingsSwitch label="没有新提交就跳过" hint={`${team.trunk} 和上次跑完时一样就不开会话`} value={draft.skipUnchanged} onValueChange={(skipUnchanged) => set({ skipUnchanged })} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="谁来跑">
        <SettingsCard>
          <AgentPicker
            value={{ model, ...(thinking && { thinking }), ...(mode && { mode }) }} errorOf={errorOf}
            onChange={(agent) => setDraft(({ model: _model, thinking: _thinking, mode: _mode, ...rest }) => ({ ...rest, ...agent }))}
          />
          <NumberField label="超时（分钟）" hint="这么久没有动静就停掉，算失败" value={draft.timeoutMinutes} onChange={(v) => set({ timeoutMinutes: num(v) })} error={errorOf("timeoutMinutes")} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="做什么">
        <SettingsCard>
          <JobPrompt value={draft.prompt} onChange={(prompt) => set({ prompt })} error={errorOf("prompt")} />
        </SettingsCard>
      </SettingsSection>
      {isNew ? null : (
        <SettingsCard>
          <SettingsAction
            label={removing ? "确定删除？" : "删除这个任务"} hint={`正在跑的会跑完${job.issue === undefined ? "" : `；运行记录留在 Issue #${job.issue}`}`}
            actionLabel={removing ? "确定" : "删除"} disabled={task.busy}
            onPress={() => (removing ? void task.run(async () => { if (await commit({ ...team, jobs: others })) back(); }) : setRemoving(true))}
          />
        </SettingsCard>
      )}
      {task.error ? <Note tone="danger">{`没删成功：${task.error}`}</Note> : null}
      {bar}
    </>
  );
}

function Day({ label, on, onPress }: { label: string; on: boolean; onPress(): void }) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={`周${label}`} accessibilityState={{ selected: on }} onPress={onPress}
      style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center", borderRadius: 16, borderWidth: 1, borderColor: on ? colors.accent : colors.border, backgroundColor: on ? colors.accent : "transparent" }}
    >
      <Text style={{ color: on ? colors.accentForeground : colors.foreground, fontSize: 13 }}>{label}</Text>
    </Pressable>
  );
}
