/** 本机工作区（worktree）管理：列出每个单子以及定时任务、Bug 分诊的工作树，支持安全删除并保留分支 */
import { ActionIcon, Alert, Badge, Button, Center, Group as Row, Loader, Modal, ScrollArea, SegmentedControl, Select, Stack, Text, Title, Tooltip, UnstyledButton } from "@mantine/core";
import { IconAlertTriangle, IconBrandGithub, IconExternalLink, IconFolder, IconFolderOpen, IconGitBranch, IconRefresh, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import type { DesktopState, WorktreeItem, WorktreeStage } from "../shared/desktop.ts";
import { api, openUrl, useAction, useLoad } from "./api.ts";
import { shortName, TOOLS } from "./model.ts";
import { InfoTip } from "./parts.tsx";

const STAGE_COLOR: Record<WorktreeStage, string> = {
  running: "indigo",
  paused: "yellow",
  attention: "yellow",
  queued: "gray",
  done: "teal",
  ended: "gray",
  off: "gray",
  failed_kept: "orange",
  unknown: "gray",
};

const KIND_LABEL: Record<WorktreeItem["kind"], string> = {
  task: "任务单",
  triage: "Bug 分诊",
  job: "定时任务",
};

export function RemoveWorktreeModal({
  item,
  busy,
  onClose,
  onConfirm,
}: {
  item: WorktreeItem | undefined;
  busy: boolean;
  onClose(): void;
  onConfirm(item: WorktreeItem): void;
}) {
  return (
    <Modal opened={item !== undefined} onClose={onClose} title="删除工作区（保留分支）" centered size="md">
      {item ? (
        <Stack gap={12}>
          {item.beforeMergeable ? (
            <Alert color="yellow" radius="md" icon={<IconAlertTriangle size={17} />} title={`单子尚未到可合并阶段（当前：${item.stageLabel}）`}>
              <Text size="xs" lh={1.5}>
                删除后仅移除本地 worktree 目录，本地分支 <code>{item.branch}</code> 会完整保留。后续继续处理该单时，会按该分支重新创建工作区。
              </Text>
            </Alert>
          ) : (
            <Text size="sm" lh={1.5}>
              将删除本地 worktree 目录，本地分支 <code>{item.branch}</code> 会完整保留。
            </Text>
          )}
          {item.unpushed ? (
            <Alert color="blue" variant="light" radius="md">
              <Text size="xs" lh={1.5}>
                检测到分支 <code>{item.branch}</code> 有尚未推送到远端的提交，删除工作树后这些提交仍会保留在本地分支中，不会丢失。
              </Text>
            </Alert>
          ) : null}
          <div className="code-block">
            <Text size="xs" fw={600} className="text">{`${item.repo}${item.number !== undefined ? ` #${item.number}` : ""} · ${item.title}`}</Text>
            <Text size="xs" c="dimmed" mt={4} className="text">{`分支：${item.branch}`}</Text>
            <Text size="xs" c="dimmed" mt={2} className="text" style={{ wordBreak: "break-all" }}>{`目录：${item.dir}`}</Text>
          </div>
          <Row justify="flex-end" mt={4}>
            <Button variant="default" disabled={busy} onClick={onClose}>取消</Button>
            <Button color={item.beforeMergeable ? "red" : "indigo"} loading={busy} onClick={() => onConfirm(item)}>
              确认删除（保留分支）
            </Button>
          </Row>
        </Stack>
      ) : null}
    </Modal>
  );
}

export function Worktrees({
  state,
  reload,
  openTicket,
}: {
  state: DesktopState;
  reload(): Promise<void>;
  openTicket(repo: string, ref: string): void;
}) {
  const { busy, run } = useAction();
  const [repoFilter, setRepoFilter] = useState<string>("all");
  const [kindFilter, setKindFilter] = useState<"all" | "task" | "other">("all");
  const [confirming, setConfirming] = useState<WorktreeItem>();
  const list = useLoad(`${state.settings.tool}-${state.tool.connected}-${state.worktreeCount}-${state.board.readAt}`, () => api.worktrees());

  const items = list.data ?? [];
  const hasOtherKinds = items.some((i) => i.kind !== "task");
  const repos = [...new Set(items.map((i) => i.repo))];
  const filtered = items.filter((item) => {
    if (repoFilter !== "all" && item.repo !== repoFilter) return false;
    if (kindFilter === "task" && item.kind !== "task") return false;
    if (kindFilter === "other" && item.kind === "task") return false;
    return true;
  });
  const runningCount = items.filter((i) => i.running).length;
  const removableCount = items.filter((i) => !i.running && !i.uncommitted).length;

  const remove = (item: WorktreeItem) =>
    void run(async () => {
      await api.removeWorktree(item.id);
      setConfirming(undefined);
      await reload();
      list.reload();
    }, `已删除工作区（已保留分支 ${item.branch}）`);

  return (
    <main className="page">
      <header className="page-header">
        <div className="drag" style={{ height: 10 }} />
        <Row justify="space-between" wrap="nowrap" align="center" gap={16}>
          <Row gap={8} wrap="nowrap">
            <Title order={2} fz={19}>工作区</Title>
            <InfoTip label="列出本机由 Foreman 创建的 worktree，支持手动删除并保留本地分支。运行中或有未提交改动的工作区不能删除。" />
          </Row>
          <Button size="xs" variant="default" leftSection={<IconRefresh size={14} />} loading={busy} onClick={list.reload}>
            刷新
          </Button>
        </Row>
      </header>

      {list.data === undefined && list.error === undefined ? (
        <Center flex={1}><Loader size="sm" /></Center>
      ) : (
        <ScrollArea flex={1} scrollbarSize={7}>
          <Stack gap={14} p="20px 28px 40px" maw={880} mx="auto" w="100%">
            {list.error ? (
              <Alert color="yellow" radius="md" icon={<IconAlertTriangle size={17} />} title={`读不到 ${TOOLS[state.settings.tool]} 里的工作区`}>
                <Text size="xs" className="text">{list.error}</Text>
              </Alert>
            ) : null}

            {items.length ? (
              <Row justify="space-between" align="center" wrap="wrap" gap={10}>
                <Row gap={8} wrap="wrap">
                  <Badge size="sm" variant="light" color="gray">{`共 ${items.length} 个`}</Badge>
                  {runningCount > 0 ? <Badge size="sm" variant="light" color="indigo">{`运行中 ${runningCount}`}</Badge> : null}
                  <Badge size="sm" variant="light" color="teal">{`可删除 ${removableCount}`}</Badge>
                </Row>
                <Row gap={8} wrap="wrap">
                  {hasOtherKinds ? (
                    <SegmentedControl
                      aria-label="工作区类型筛选"
                      size="xs"
                      value={kindFilter}
                      onChange={(v) => setKindFilter(v as typeof kindFilter)}
                      data={[
                        { value: "all", label: "全部" },
                        { value: "task", label: "任务单" },
                        { value: "other", label: "定时任务与分诊" },
                      ]}
                    />
                  ) : null}
                  {repos.length > 1 ? (
                    <Select
                      aria-label="按项目筛选工作区"
                      size="xs"
                      w={170}
                      allowDeselect={false}
                      value={repoFilter}
                      onChange={(v) => setRepoFilter(v ?? "all")}
                      data={[{ value: "all", label: "全部项目" }, ...repos.map((r) => ({ value: r, label: shortName(r) }))]}
                    />
                  ) : null}
                </Row>
              </Row>
            ) : null}

            {!list.error && !filtered.length ? (
              <section className="panel panel-pad">
                <Text size="sm" c="dimmed" ta="center" py={24}>
                  {items.length ? "当前筛选条件下没有工作区。" : "当前本机没有 Foreman 创建的工作区。"}
                </Text>
              </section>
            ) : null}

            {filtered.map((item) => {
              const deleteDisabled = busy || item.running || item.uncommitted;
              const deleteTip = item.running
                ? "运行中，不能删除；如需清理请先在单子详情页暂停或停手"
                : item.uncommitted
                  ? "工作树有未提交改动，为避免丢失代码不能删除"
                  : item.beforeMergeable
                    ? "删除工作区并保留分支（单子尚未到可合并阶段，需确认）"
                    : "删除工作区并保留分支";
              const openLink = item.pr?.url ?? item.url;
              return (
                <section key={item.id} className="panel panel-pad" aria-label={`${item.branch} 工作区`}>
                  <Row justify="space-between" align="flex-start" wrap="nowrap" gap={16}>
                    <Stack gap={6} style={{ minWidth: 0, flex: 1 }}>
                      <Row gap={8} wrap="wrap" align="center">
                        {item.kind !== "task" ? (
                          <Badge size="xs" variant="outline" color="gray" style={{ flex: "none" }}>{KIND_LABEL[item.kind]}</Badge>
                        ) : null}
                        {item.inBoard && item.ref ? (
                          <UnstyledButton onClick={() => openTicket(item.repo, item.ref!)} style={{ minWidth: 0 }}>
                            <Text size="sm" fw={650} c="indigo" truncate>
                              {`${item.number !== undefined ? `#${item.number} ` : ""}${item.title}`}
                            </Text>
                          </UnstyledButton>
                        ) : (
                          <Text size="sm" fw={650} truncate className="text">
                            {`${item.number !== undefined ? `#${item.number} ` : ""}${item.title}`}
                          </Text>
                        )}
                        <Badge size="xs" variant="light" color={STAGE_COLOR[item.stage]} style={{ flex: "none" }}>
                          {item.stageLabel}
                        </Badge>
                        {item.pr ? (
                          <Badge size="xs" variant="outline" color="gray" style={{ flex: "none" }}>{`PR #${item.pr.number}`}</Badge>
                        ) : null}
                      </Row>

                      <Row gap={10} wrap="wrap" align="center">
                        <Row gap={4} wrap="nowrap">
                          <IconFolder size={13} color="var(--muted)" />
                          <Text size="xs" c="dimmed">{shortName(item.repo)}</Text>
                        </Row>
                        <Row gap={4} wrap="nowrap">
                          <IconGitBranch size={13} color="var(--muted)" />
                          <Text size="xs" fw={500} className="text" ff="monospace">{item.branch}</Text>
                        </Row>
                        {item.hasRunningSession ? (
                          <Badge size="xs" variant="dot" color="indigo">会话运行中</Badge>
                        ) : null}
                        {item.uncommitted ? (
                          <Badge size="xs" variant="light" color="red">有未提交改动</Badge>
                        ) : item.unpushed ? (
                          <Badge size="xs" variant="light" color="yellow">有未推送提交（保留在分支）</Badge>
                        ) : (
                          <Text size="xs" c="dimmed">工作树干净</Text>
                        )}
                      </Row>

                      <Text size="xs" c="dimmed" className="text" ff="monospace" style={{ wordBreak: "break-all" }}>
                        {item.dir}
                      </Text>
                    </Stack>

                    <Row gap={6} wrap="nowrap" style={{ flex: "none" }}>
                      {openLink ? (
                        <Tooltip label="在 GitHub 查看">
                          <ActionIcon size="sm" variant="subtle" color="gray" aria-label={`查看 ${item.branch}`} onClick={() => openUrl(openLink)}>
                            <IconBrandGithub size={15} />
                          </ActionIcon>
                        </Tooltip>
                      ) : null}
                      <Tooltip label="打开本地目录">
                        <ActionIcon
                          size="sm"
                          variant="default"
                          disabled={busy}
                          aria-label={`打开目录 ${item.branch}`}
                          onClick={() => void run(() => api.openFolder(item.dir))}
                        >
                          <IconFolderOpen size={14} />
                        </ActionIcon>
                      </Tooltip>
                      {item.sessions > 0 ? (
                        <Tooltip label={`在 ${TOOLS[state.settings.tool]} 中打开会话`}>
                          <ActionIcon
                            size="sm"
                            variant="default"
                            disabled={busy}
                            aria-label={`打开会话 ${item.branch}`}
                            onClick={() => void run(() => api.openWorkspace(item.id))}
                          >
                            <IconExternalLink size={14} />
                          </ActionIcon>
                        </Tooltip>
                      ) : null}
                      <Tooltip label={deleteTip}>
                        <span>
                          <Button
                            size="xs"
                            variant={item.beforeMergeable ? "light" : "default"}
                            color={deleteDisabled ? "gray" : item.beforeMergeable ? "red" : "gray"}
                            leftSection={<IconTrash size={13} />}
                            disabled={deleteDisabled}
                            aria-label={`删除工作区 ${item.branch}`}
                            onClick={() => setConfirming(item)}
                          >
                            删除
                          </Button>
                        </span>
                      </Tooltip>
                    </Row>
                  </Row>
                </section>
              );
            })}
          </Stack>
        </ScrollArea>
      )}

      <RemoveWorktreeModal item={confirming} busy={busy} onClose={() => setConfirming(undefined)} onConfirm={remove} />
    </main>
  );
}
