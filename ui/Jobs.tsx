/** 所有项目的定时任务：上次怎么样、下次什么时候，可以立即跑一次 */
import { ActionIcon, Badge, Divider, Group as Row, ScrollArea, SimpleGrid, Stack, Text, Title, Tooltip } from "@mantine/core";
import { IconExternalLink, IconFileText, IconFolder, IconPlayerPlay, IconSettings } from "@tabler/icons-react";
import type { JobCard } from "../shared/board.ts";
import { whenText } from "../shared/format.ts";
import { scheduleText } from "../shared/jobs.ts";
import { api, openUrl, useAction } from "./api.ts";
import { shortName } from "./model.ts";
import { InfoTip } from "./parts.tsx";

const TONE = { running: "indigo", quota: "yellow", ok: "teal", failed: "red", skipped: "gray" } as const;

export function Jobs({ jobs, reload, openProject }: { jobs: JobCard[]; reload(): Promise<void>; openProject(repo: string): void }) {
  return (
    <main className="page">
      <header className="page-header">
        <div className="drag" style={{ height: 10 }} />
        <Row gap={8} wrap="nowrap">
          <Title order={2} fz={19}>定时任务</Title>
          <InfoTip label="到点自动开启会话执行。添加和修改请在左侧对应项目的“定时任务”中配置。" />
        </Row>
      </header>
      <ScrollArea flex={1} scrollbarSize={7}>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing={14} p="24px 28px 40px" maw={880} mx="auto" w="100%">
          {jobs.map((job) => <Job key={`${job.repo}/${job.id}`} job={job} reload={reload} openProject={openProject} />)}
        </SimpleGrid>
      </ScrollArea>
    </main>
  );
}

function Job({ job, reload, openProject }: { job: JobCard; reload(): Promise<void>; openProject(repo: string): void }) {
  const { busy, run } = useAction();
  const { repo, last, workspaceId, issue } = job;
  const now = Date.now();
  const lastTip = last ? `上次：${whenText(last.at, now)} · ${last.by}` : "尚未运行过";

  return (
    <section className="panel panel-pad" aria-label={job.name}>
      <Stack gap={12}>
        <div>
          <Row justify="space-between" wrap="nowrap" gap={8}>
            <Row gap={8} wrap="nowrap" style={{ minWidth: 0 }}>
              <Text size="sm" fw={650} truncate>{job.name}</Text>
              <InfoTip label={lastTip} />
            </Row>
            {last ? <Badge size="xs" variant="light" color={TONE[last.status]} style={{ flex: "none" }}>{last.text}</Badge> : null}
          </Row>
          <Text size="xs" c="dimmed" mt={6}>
            {`${scheduleText(job)} · ${job.next === undefined ? "已暂停" : `下次 ${whenText(job.next, now)}`}`}
          </Text>
        </div>

        <Divider color="var(--line-subtle)" />

        <Row justify="space-between" wrap="nowrap" gap={8}>
          <Tooltip label={repo}>
            <Row gap={5} wrap="nowrap" style={{ minWidth: 0 }}>
              <IconFolder size={13} color="var(--muted)" />
              <Text size="xs" c="dimmed" truncate>{shortName(repo)}</Text>
            </Row>
          </Tooltip>
          <Row gap={6} wrap="nowrap" style={{ flex: "none" }}>
            {issue === undefined ? null : (
              <Tooltip label="查看记录 Issue">
                <ActionIcon size="sm" variant="subtle" color="gray" aria-label="记录" onClick={() => openUrl(`https://github.com/${repo}/issues/${issue}`)}>
                  <IconFileText size={15} />
                </ActionIcon>
              </Tooltip>
            )}
            <Tooltip label="修改任务配置">
              <ActionIcon size="sm" variant="subtle" color="gray" aria-label="修改" onClick={() => openProject(repo)}>
                <IconSettings size={15} />
              </ActionIcon>
            </Tooltip>
            {workspaceId === undefined ? null : (
              <Tooltip label="打开会话">
                <ActionIcon size="sm" variant="default" disabled={busy} aria-label="打开会话" onClick={() => void run(() => api.openWorkspace(workspaceId))}>
                  <IconExternalLink size={14} />
                </ActionIcon>
              </Tooltip>
            )}
            {job.canRun ? (
              <Tooltip label="立即跑一次">
                <ActionIcon size="sm" variant="default" loading={busy} aria-label={`立即跑一次${job.name}`} onClick={() => void run(async () => { await api.runJob(repo, job.id); await reload(); }, "已经开始")}>
                  <IconPlayerPlay size={14} />
                </ActionIcon>
              </Tooltip>
            ) : null}
          </Row>
        </Row>
      </Stack>
    </section>
  );
}
