/** 一个项目的定时任务：列表和每个任务的设置。改的是草稿，和开发流程一起保存 */
import { Button, Chip, Code, Group as Row, Menu, Select, Switch, Text, Textarea, TextInput, UnstyledButton } from "@mantine/core";
import { IconArrowLeft, IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { agentText } from "../../shared/format.ts";
import { BLANK_TEMPLATE, JOB_PLACEHOLDERS, JOB_TEMPLATES, jobRules, scheduleText } from "../../shared/jobs.ts";
import type { AgentChoice, Job } from "../../shared/settings.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { Count, Setting } from "./parts.tsx";

const WEEK = [["一", 1], ["二", 2], ["三", 3], ["四", 4], ["五", 5], ["六", 6], ["日", 0]] as const;
const ZONES = Intl.supportedValuesOf("timeZone");
const agentOf = ({ model, thinking, mode }: AgentChoice): AgentChoice => ({ model, ...(thinking && { thinking }), ...(mode && { mode }) });

export function JobSettings({ jobs, agent, trunk, hasIssue, errors, onChange }: { jobs: Job[]; agent: AgentChoice; trunk: string; hasIssue: boolean; errors: Map<string, string>; onChange(jobs: Job[]): void }) {
  const [open, setOpen] = useState<string>();
  const at = jobs.findIndex((j) => j.id === open);
  const put = (job: Job) => onChange(jobs.map((j) => (j.id === job.id ? job : j)));
  const add = (template: typeof BLANK_TEMPLATE) => {
    let id = template.id;
    for (let n = 2; jobs.some((j) => j.id === id); n++) id = `${template.id}-${n}`;
    onChange([...jobs, { ...template, id, ...agentOf(agent), enabled: false, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, timeoutMinutes: 60, since: 0 }]);
    setOpen(id);
  };
  if (jobs[at]) {
    return <JobForm key={open} job={jobs[at]} trunk={trunk} errorOf={(field) => errors.get(`jobs.${at}.${field}`)} onChange={put} back={() => setOpen(undefined)} remove={() => { onChange(jobs.filter((j) => j.id !== open)); setOpen(undefined); }} />;
  }
  return (
    <>
      {jobs.map((job, i) => (
        <Setting key={job.id} label={job.name || "没有名字"} hint={[job.days.length ? scheduleText(job) : "没选星期", agentText(job), job.issue === undefined ? "保存后建记录 Issue" : `记录在 #${job.issue}`].join(" · ")} error={[...errors.keys()].some((k) => k.startsWith(`jobs.${i}.`)) ? "有没填对的" : undefined}>
          <Row gap={12} wrap="nowrap">
            <Switch aria-label={`启用${job.name}`} checked={job.enabled} onChange={(e) => put({ ...job, enabled: e.currentTarget.checked })} />
            <Button variant="default" aria-label={`修改${job.name}`} onClick={() => setOpen(job.id)}>修改</Button>
          </Row>
        </Setting>
      ))}
      <Row my={12} justify="space-between" wrap="nowrap" align="flex-start">
        <Text size="xs" c="dimmed">{`每个任务有一张记录 Issue，写着最近几次的结果，${hasIssue ? "保存时自动建好" : "等有了设置 Issue 才会建，在那之前不会运行"}。`}</Text>
        <Menu position="bottom-end" withinPortal>
          <Menu.Target><Button flex="none" variant="light" size="xs" leftSection={<IconPlus size={14} />}>添加任务</Button></Menu.Target>
          <Menu.Dropdown>
            {JOB_TEMPLATES.map((t) => <Menu.Item key={t.id} onClick={() => add(t)}>{t.name}</Menu.Item>)}
            <Menu.Divider />
            <Menu.Item onClick={() => add(BLANK_TEMPLATE)}>空白任务</Menu.Item>
          </Menu.Dropdown>
        </Menu>
      </Row>
    </>
  );
}

function JobForm({ job, trunk, errorOf, onChange, back, remove }: { job: Job; trunk: string; errorOf(field: string): string | undefined; onChange(job: Job): void; back(): void; remove(): void }) {
  const set = (change: Partial<Job>) => onChange({ ...job, ...change });
  const { model: _m, thinking: _t, mode: _o, ...rest } = job;
  return (
    <>
      <Row justify="space-between" py={6}>
        <UnstyledButton onClick={back}><Row gap={6}><IconArrowLeft size={15} /><Text size="sm">全部任务</Text></Row></UnstyledButton>
        <Button size="xs" variant="subtle" color="red" leftSection={<IconTrash size={14} />} onClick={remove}>删除任务</Button>
      </Row>
      <Setting label="启用" hint="关掉后不再开始新的一次，正在跑的会跑完"><Switch aria-label="启用任务" checked={job.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} /></Setting>
      <Setting label="名字" error={errorOf("name")}><TextInput aria-label="任务名字" w={240} value={job.name} onChange={(e) => set({ name: e.currentTarget.value })} /></Setting>
      <Setting label="星期" error={errorOf("days")}>
        <Chip.Group multiple value={job.days.map(String)} onChange={(days) => set({ days: days.map(Number).sort() })}>
          <Row gap={4} wrap="nowrap">{WEEK.map(([label, day]) => <Chip key={day} size="xs" value={String(day)}>{label}</Chip>)}</Row>
        </Chip.Group>
      </Setting>
      <Setting label="几点" hint="到点时没有机器在线，最先上线的会补跑" error={errorOf("time") ?? errorOf("timezone")}>
        <Row gap={8} wrap="nowrap">
          <TextInput aria-label="几点" w={80} placeholder="03:00" value={job.time} onChange={(e) => set({ time: e.currentTarget.value })} />
          <Select aria-label="时区" w={190} searchable allowDeselect={false} limit={50} data={ZONES.includes(job.timezone) ? ZONES : [job.timezone, ...ZONES]} value={job.timezone} onChange={(timezone) => { if (timezone) set({ timezone }); }} />
        </Row>
      </Setting>
      <Setting label="没有新提交就跳过" hint={`${trunk} 和上次跑完时一样，就不开会话`}><Switch aria-label="没有新提交就跳过" checked={job.skipUnchanged} onChange={(e) => set({ skipUnchanged: e.currentTarget.checked })} /></Setting>
      <Setting label="模型" error={errorOf("model")}><AgentPicker name="任务" value={agentOf(job)} onChange={(agent) => onChange({ ...rest, ...agent })} /></Setting>
      <Setting label="超时" hint="这么久没有动静就停掉，算失败" error={errorOf("timeoutMinutes")}><Count label="任务的超时" unit="分钟" value={job.timeoutMinutes} onChange={(timeoutMinutes) => set({ timeoutMinutes })} /></Setting>
      <Textarea my={14} label="做什么" autosize minRows={8} maxRows={24} value={job.prompt} error={errorOf("prompt")} onChange={(e) => set({ prompt: e.currentTarget.value })} />
      <Text size="sm" fw={600} mb={6}>可以用的占位符</Text>
      {Object.entries(JOB_PLACEHOLDERS).map(([name, help]) => <Text key={name} size="xs" c="dimmed" mb={4} className="text"><Code>{`{{${name}}}`}</Code>{` ${help}`}</Text>)}
      <Text size="sm" fw={600} mt={16} mb={6}>程序会接在后面的固定要求，不能改</Text>
      <Text size="xs" className="text report" p={12} style={{ background: "var(--list)", borderRadius: 8 }}>{jobRules({ branch: "{{branch}}", head: "{{head}}", trunk: "{{trunk}}" })}</Text>
    </>
  );
}
