/** 所有项目的定时任务：上次怎么样、下次什么时候，可以立即跑一次 */
import { Badge, Button, Group as Row, ScrollArea, Text, Title } from "@mantine/core";
import type { JobCard } from "../../shared/board.ts";
import { whenText } from "../../shared/format.ts";
import { scheduleText } from "../../shared/jobs.ts";
import { api, openUrl, useAction } from "./api.ts";
import { shortName } from "./model.ts";

const TONE = { running: "indigo", quota: "yellow", ok: "teal", failed: "red", skipped: "gray" } as const;

export function Jobs({ jobs, reload, openProject }: { jobs: JobCard[]; reload(): Promise<void>; openProject(repo: string): void }) {
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <div style={{ padding: "0 32px 16px", borderBottom: "1px solid var(--line)" }}>
        <Title order={2} fz={22}>定时任务</Title>
        <Text size="sm" c="dimmed">到点自动开一个会话去做。添加和修改在项目的“定时任务”一栏。</Text>
      </div>
      <ScrollArea flex={1}>
        <div style={{ maxWidth: 864, padding: "8px 32px 40px" }}>
          {jobs.map((job) => <Job key={`${job.repo}/${job.id}`} job={job} reload={reload} openProject={openProject} />)}
        </div>
      </ScrollArea>
    </main>
  );
}

function Job({ job, reload, openProject }: { job: JobCard; reload(): Promise<void>; openProject(repo: string): void }) {
  const { busy, run } = useAction();
  const { repo, last, workspaceId, issue } = job;
  const now = Date.now();
  return (
    <section className="setting" aria-label={job.name}>
      <div>
        <Row gap={8}><Text size="sm" fw={600}>{job.name}</Text>{last ? <Badge size="sm" variant="light" color={TONE[last.status]}>{last.text}</Badge> : null}</Row>
        <Text size="xs" c="dimmed">{`${shortName(repo)} · ${scheduleText(job)} · ${job.next === undefined ? "已暂停" : `下次 ${whenText(job.next, now)}`}`}</Text>
        <Text size="xs" c="dimmed">{last ? `上次 ${whenText(last.at, now)}，在 ${last.by}` : "还没有运行过"}</Text>
      </div>
      <Row gap={8} wrap="nowrap" style={{ flex: "none" }}>
        {issue === undefined ? null : <Button size="xs" variant="subtle" color="gray" onClick={() => openUrl(`https://github.com/${repo}/issues/${issue}`)}>记录</Button>}
        <Button size="xs" variant="subtle" color="gray" onClick={() => openProject(repo)}>修改</Button>
        {workspaceId === undefined ? null : <Button size="xs" variant="default" disabled={busy} onClick={() => void run(() => api.openWorkspace(workspaceId))}>打开会话</Button>}
        {job.canRun ? <Button size="xs" variant="default" loading={busy} aria-label={`立即跑一次${job.name}`} onClick={() => void run(async () => { await api.runJob(repo, job.id); await reload(); }, "已经开始")}>立即跑一次</Button> : null}
      </Row>
    </section>
  );
}
