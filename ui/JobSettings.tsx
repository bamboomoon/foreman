/** 一个项目的定时任务：列表和每个任务的设置。改的是草稿，和开发流程一起保存 */
import { ActionIcon, Button, Chip, Code, Collapse, Group as Row, Menu, Select, Stack, Switch, Text, Textarea, TextInput, Tooltip, UnstyledButton } from "@mantine/core";
import { IconArrowLeft, IconChevronRight, IconPlus, IconSettings, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { agentText } from "../shared/format.ts";
import { BLANK_TEMPLATE, JOB_PLACEHOLDERS, JOB_TEMPLATES, jobRules, scheduleText } from "../shared/jobs.ts";
import type { AgentChoice, Job } from "../shared/settings.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { Count, Panel, Setting } from "./parts.tsx";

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
  const issueTip = `每个任务对应一张记录 Issue，${hasIssue ? "保存时自动创建" : "创建设置 Issue 后才会自动建立并运行"}。`;
  return (
    <Panel
      title="任务列表"
      hint={issueTip}
      action={
        <Menu position="bottom-end" withinPortal>
          <Menu.Target><Button variant="light" size="xs" leftSection={<IconPlus size={14} />}>添加任务</Button></Menu.Target>
          <Menu.Dropdown>
            {JOB_TEMPLATES.map((t) => <Menu.Item key={t.id} onClick={() => add(t)}>{t.name}</Menu.Item>)}
            <Menu.Divider />
            <Menu.Item onClick={() => add(BLANK_TEMPLATE)}>空白任务</Menu.Item>
          </Menu.Dropdown>
        </Menu>
      }
    >
      {jobs.length ? jobs.map((job, i) => (
        <Setting
          key={job.id}
          label={job.name || "未命名任务"}
          sub={[job.days.length ? scheduleText(job) : "未选星期", agentText(job), job.issue === undefined ? "待建记录 Issue" : `记录在 #${job.issue}`].join(" · ")}
          error={[...errors.keys()].some((k) => k.startsWith(`jobs.${i}.`)) ? "有未填对的项" : undefined}
        >
          <Row gap={10} wrap="nowrap">
            <Switch aria-label={`启用${job.name}`} checked={job.enabled} onChange={(e) => put({ ...job, enabled: e.currentTarget.checked })} />
            <Tooltip label="编辑任务">
              <ActionIcon variant="default" aria-label={`修改${job.name}`} onClick={() => setOpen(job.id)}>
                <IconSettings size={15} />
              </ActionIcon>
            </Tooltip>
          </Row>
        </Setting>
      )) : (
        <Text size="xs" c="dimmed" py={20}>暂无定时任务</Text>
      )}
    </Panel>
  );
}

function JobForm({ job, trunk, errorOf, onChange, back, remove }: { job: Job; trunk: string; errorOf(field: string): string | undefined; onChange(job: Job): void; back(): void; remove(): void }) {
  const [showRef, setShowRef] = useState(false);
  const set = (change: Partial<Job>) => onChange({ ...job, ...change });
  const { model: _m, thinking: _t, mode: _o, ...rest } = job;
  return (
    <Stack gap={16}>
      <Row justify="space-between">
        <UnstyledButton onClick={back}>
          <Row gap={6}><IconArrowLeft size={15} /><Text size="sm" fw={500}>全部任务</Text></Row>
        </UnstyledButton>
        <Button size="xs" variant="subtle" color="red" leftSection={<IconTrash size={14} />} onClick={remove}>删除任务</Button>
      </Row>

      <Panel title="基本信息">
        <Setting label="启用" hint="关掉后不再开始新的一次，正在跑的会跑完"><Switch aria-label="启用任务" checked={job.enabled} onChange={(e) => set({ enabled: e.currentTarget.checked })} /></Setting>
        <Setting label="名字" error={errorOf("name")}><TextInput aria-label="任务名字" size="sm" w={240} value={job.name} onChange={(e) => set({ name: e.currentTarget.value })} /></Setting>
      </Panel>

      <Panel title="触发计划">
        <Setting label="星期" error={errorOf("days")}>
          <Chip.Group multiple value={job.days.map(String)} onChange={(days) => set({ days: days.map(Number).sort() })}>
            <Row gap={4} wrap="nowrap">{WEEK.map(([label, day]) => <Chip key={day} size="xs" value={String(day)}>{label}</Chip>)}</Row>
          </Chip.Group>
        </Setting>
        <Setting label="几点" hint="到点时没有机器在线，最先上线的会补跑" error={errorOf("time") ?? errorOf("timezone")}>
          <Row gap={8} wrap="nowrap">
            <TextInput aria-label="几点" size="sm" w={78} placeholder="03:00" value={job.time} onChange={(e) => set({ time: e.currentTarget.value })} />
            <Select aria-label="时区" size="sm" w={190} searchable allowDeselect={false} limit={50} data={ZONES.includes(job.timezone) ? ZONES : [job.timezone, ...ZONES]} value={job.timezone} onChange={(timezone) => { if (timezone) set({ timezone }); }} />
          </Row>
        </Setting>
        <Setting label="无新提交跳过" hint={`${trunk} 与上次跑完时一致则跳过`}><Switch aria-label="没有新提交就跳过" checked={job.skipUnchanged} onChange={(e) => set({ skipUnchanged: e.currentTarget.checked })} /></Setting>
      </Panel>

      <Panel title="执行配置">
        <Setting label="模型" error={errorOf("model")}><AgentPicker name="任务" value={agentOf(job)} onChange={(agent) => onChange({ ...rest, ...agent })} /></Setting>
        <Setting label="超时" hint="这么久没有动静就停掉，算失败" error={errorOf("timeoutMinutes")}><Count label="任务的超时" unit="分钟" value={job.timeoutMinutes} onChange={(timeoutMinutes) => set({ timeoutMinutes })} /></Setting>
      </Panel>

      <Panel title="任务指令" padded>
        <Textarea aria-label="做什么" placeholder="描述任务要做什么…" autosize minRows={6} maxRows={20} value={job.prompt} error={errorOf("prompt")} onChange={(e) => set({ prompt: e.currentTarget.value })} />
        <UnstyledButton mt={12} onClick={() => setShowRef((v) => !v)}>
          <Row gap={4}>
            <IconChevronRight size={13} style={{ transform: showRef ? "rotate(90deg)" : undefined, transition: "transform 140ms ease" }} />
            <Text size="xs" c="dimmed">占位符与固定规则</Text>
          </Row>
        </UnstyledButton>
        <Collapse expanded={showRef}>
          <Stack gap={6} mt={10}>
            {Object.entries(JOB_PLACEHOLDERS).map(([name, help]) => (
              <Text key={name} size="xs" c="dimmed" className="text"><Code>{`{{${name}}}`}</Code>{` ${help}`}</Text>
            ))}
            <Text size="xs" className="text report code-block" mt={4}>
              {jobRules({ branch: "{{branch}}", head: "{{head}}", trunk: "{{trunk}}" })}
            </Text>
          </Stack>
        </Collapse>
      </Panel>
    </Stack>
  );
}
