/** 所有项目的定时任务：定时开关、运行状态、上次摘要或失败原因，可以立即跑一次 */
import { ActionIcon, Alert, Badge, Collapse, Divider, Group as Row, ScrollArea, SimpleGrid, Stack, Text, Title, Tooltip, UnstyledButton } from "@mantine/core";
import { IconAlertTriangle, IconChevronDown, IconChevronRight, IconExternalLink, IconFileText, IconFolder, IconPlayerPlay, IconSettings } from "@tabler/icons-react";
import { useState } from "react";
import type { JobCard } from "../shared/board.ts";
import { whenText } from "../shared/format.ts";
import { scheduleText } from "../shared/jobs.ts";
import { api, openSession, openUrl, useAction } from "./api.ts";
import { shortName } from "./model.ts";
import { InfoTip } from "./parts.tsx";

const TONE = { running: "indigo", quota: "yellow", ok: "teal", failed: "red", skipped: "gray" } as const;
const SUMMARY_LIMIT = 140;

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
  const [expanded, setExpanded] = useState(false);
  const { repo, last, phase, error, workspaceId, sessionId, issue } = job;
  const now = Date.now();
  const running = last?.status === "running" || last?.status === "quota";
  const elapsedMinutes = running && last ? Math.max(1, Math.round((now - (last.startedAt ?? last.at)) / 60_000)) : undefined;
  const runSummary = running && last
    ? `${last.status === "quota" ? "等待额度恢复" : "运行中"} · 已用 ${elapsedMinutes} 分钟 · ${last.by}`
    : last
      ? `上次：${whenText(last.at, now)} · ${last.by}`
      : "尚未运行过";
  const report = last?.report?.trim();
  const showPreview = report !== undefined && (last?.status === "failed" || last?.status === "quota");
  const preview = showPreview ? firstLines(report) : undefined;
  const canOpen = sessionId !== undefined || workspaceId !== undefined;
  const openRun = () => {
    if (sessionId !== undefined) openSession(sessionId);
    else if (workspaceId !== undefined) void run(() => api.openWorkspace(workspaceId));
  };

  return (
    <section className="panel panel-pad" aria-label={job.name}>
      <Stack gap={12}>
        <div>
          <Row justify="space-between" wrap="nowrap" gap={8}>
            <Row gap={6} wrap="nowrap" style={{ minWidth: 0 }}>
              <Text size="sm" fw={650} truncate>{job.name}</Text>
              <Badge size="xs" variant="light" color={job.enabled ? "teal" : "gray"} style={{ flex: "none" }}>
                {job.enabled ? "已启用" : "已暂停"}
              </Badge>
            </Row>
            {last || phase ? (
              <Badge size="xs" variant="light" color={last ? TONE[last.status] : "indigo"} style={{ flex: "none" }}>
                {phase ?? last!.text}
              </Badge>
            ) : null}
          </Row>
          <Text size="xs" c="dimmed" mt={6}>
            {`${scheduleText(job)} · ${job.next === undefined ? "定时未开启" : `下次 ${whenText(job.next, now)}`}`}
          </Text>
          <Text size="xs" c="dimmed" mt={3} truncate>
            {`${runSummary} · ${job.model}`}
          </Text>
        </div>

        {error ? (
          <Alert color="red" variant="light" radius="sm" p="8px 10px" icon={<IconAlertTriangle size={14} />}>
            <Text size="xs" lh={1.45}>{`运行出错（${whenText(error.at, now)}）：${error.message}`}</Text>
          </Alert>
        ) : null}

        {report ? (
          <div>
            {showPreview && !expanded ? (
              <Text size="xs" c={last?.status === "failed" ? "red" : "dimmed"} lh={1.5} style={{ whiteSpace: "pre-wrap" }}>
                {preview}
              </Text>
            ) : null}
            <Collapse expanded={expanded}>
              <Text
                size="xs"
                lh={1.55}
                p="8px 10px"
                style={{ whiteSpace: "pre-wrap", background: "var(--bg-subtle, rgba(127, 127, 127, 0.08))", borderRadius: 6, maxHeight: 240, overflowY: "auto" }}
              >
                {report}
              </Text>
            </Collapse>
            {(!showPreview || report.length > (preview?.length ?? 0)) ? (
              <UnstyledButton mt={showPreview && !expanded ? 4 : 0} onClick={() => setExpanded((v) => !v)}>
                <Row gap={4} wrap="nowrap">
                  {expanded ? <IconChevronDown size={12} color="var(--muted)" /> : <IconChevronRight size={12} color="var(--muted)" />}
                  <Text size="xs" c="dimmed">
                    {expanded ? "收起说明" : showPreview ? "展开完整原因" : "查看上次摘要"}
                  </Text>
                </Row>
              </UnstyledButton>
            ) : null}
          </div>
        ) : null}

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
            {canOpen ? (
              <Tooltip label="打开会话">
                <ActionIcon size="sm" variant="default" disabled={busy} aria-label="打开会话" onClick={openRun}>
                  <IconExternalLink size={14} />
                </ActionIcon>
              </Tooltip>
            ) : null}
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

function firstLines(text: string): string {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean).slice(0, 2).join("\n");
  return lines.length > SUMMARY_LIMIT ? `${lines.slice(0, SUMMARY_LIMIT)}…` : lines;
}
