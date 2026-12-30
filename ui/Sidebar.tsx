import { ActionIcon, Badge, Divider, Group as Row, Menu, NavLink, Progress, ScrollArea, Stack, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { IconAlertTriangle, IconBan, IconBell, IconCalendarClock, IconCircleCheck, IconClock, IconFolder, IconGitBranch, IconInbox, IconPlayerPause, IconPlayerPlay, IconProgress, IconSettings } from "@tabler/icons-react";
import appIcon from "../assets/icon.svg";
import type { Card, Column } from "../shared/board.ts";
import type { DesktopState } from "../shared/desktop.ts";
import type { PauseMode } from "../shared/settings.ts";
import type { View } from "./App.tsx";
import { api, useAction } from "./api.ts";
import { GROUPS, MAIN_GROUPS, shortName, TOOLS } from "./model.ts";

const ICONS: Record<Column, typeof IconBell> = { attention: IconBell, working: IconProgress, queued: IconClock, done: IconCircleCheck, skipped: IconBan };

export function Sidebar({ state, cards, view, setView }: { state: DesktopState; cards: Card[]; view: View; setView(view: View): void }) {
  const { busy, run } = useAction();
  const { settings, board, problems, tool } = state;
  const { machine } = settings;
  const { pause } = machine;
  const setPause = (next: PauseMode, toast: string) =>
    void run(() => api.saveSettings({ ...settings, machine: { ...machine, pause: next } }), toast);

  const item = (group?: Column) => {
    const Icon = group ? ICONS[group] : IconInbox;
    const n = group === "skipped"
      ? board.cards.filter((c) => c.column === "skipped").length
      : cards.filter((c) => (!group ? c.column !== "skipped" : c.column === group)).length;
    const active = view.at === "tickets" && view.group === group;
    return (
      <NavLink
        key={group ?? "all"}
        component="button"
        className="side-nav"
        label={group ? GROUPS[group] : "全部"}
        leftSection={<Icon size={16} stroke={1.7} />}
        active={active}
        variant="subtle"
        rightSection={group === "attention" && n ? <Badge size="xs" circle color="yellow" autoContrast>{n}</Badge> : <Text size="xs" c="dimmed">{n}</Text>}
        onClick={() => setView({ at: "tickets", ...(group && { group }) })}
      />
    );
  };

  const projectStatus = (repo: string, mode: string): { tone: "ok" | "warn" | "err" | "off"; tip: string } => {
    if (problems.some((p) => p.repo === repo)) return { tone: "err", tip: "有问题" };
    if (mode === "off") return { tone: "off", tip: "停用" };
    if (mode === "dry") return { tone: "warn", tip: "只读试跑" };
    const projectPause = board.projects.find((p) => p.repo === repo)?.pause;
    if (projectPause === "drain") return { tone: "warn", tip: "流程暂停（不接新单）" };
    if (projectPause === "all") return { tone: "warn", tip: "流程已暂停" };
    return { tone: "ok", tip: "运行中" };
  };

  const toolTone = tool.error !== undefined ? "err" : tool.connected ? "ok" : "warn";
  const toolTip = `${TOOLS[settings.tool]}：${tool.error !== undefined ? `没连上（${tool.error}）` : tool.connected ? "已连接" : "正在连接"}`;
  const runningJobs = board.jobs.filter((j) => j.last?.status === "running").length;
  const issueJobs = board.jobs.filter((j) => j.error !== undefined || j.last?.status === "failed" || j.last?.status === "quota").length;
  const jobsRight = issueJobs > 0
    ? (
      <Row gap={4} wrap="nowrap">
        {runningJobs > 0 ? <span className="dot" data-tone="ok" /> : null}
        <Badge size="xs" circle color="red" autoContrast>{issueJobs}</Badge>
      </Row>
    )
    : runningJobs > 0
      ? <Badge size="xs" variant="light" color="indigo">{`${runningJobs} 运行中`}</Badge>
      : <Text size="xs" c="dimmed">{board.jobs.length}</Text>;

  return (
    <nav className="side" aria-label="主导航">
      <div className="drag" />
      <Row gap={8} px={10} pb={10} wrap="nowrap" align="center">
        <img src={appIcon} alt="" width={20} height={20} />
        <Text size="sm" fw={700} lts={-0.2}>Foreman</Text>
        <span className="side-version">v{__APP_VERSION__}</span>
      </Row>

      <ScrollArea flex={1} scrollbarSize={5}>
        <Stack gap={2}>
          {item()}
          {MAIN_GROUPS.map(item)}
          {board.cards.some((c) => c.column === "skipped") ? item("skipped") : null}
          {board.jobs.length || machine.projects.length || state.worktreeCount > 0 ? <Divider my={6} mx={6} color="var(--line)" /> : null}
          {board.jobs.length ? (
            <NavLink
              component="button"
              className="side-nav"
              label="定时任务"
              leftSection={<IconCalendarClock size={16} stroke={1.7} />}
              active={view.at === "jobs"}
              variant="subtle"
              rightSection={jobsRight}
              onClick={() => setView({ at: "jobs" })}
            />
          ) : null}
          {machine.projects.length || state.worktreeCount > 0 ? (
            <NavLink
              component="button"
              className="side-nav"
              label="工作区"
              leftSection={<IconGitBranch size={16} stroke={1.7} />}
              active={view.at === "worktrees"}
              variant="subtle"
              rightSection={<Text size="xs" c="dimmed">{state.worktreeCount}</Text>}
              onClick={() => setView({ at: "worktrees" })}
            />
          ) : null}

          {machine.projects.length ? <div className="side-section-label">项目</div> : null}
          {machine.projects.map(({ repo, mode }) => {
            const st = projectStatus(repo, mode);
            return (
              <NavLink
                key={repo}
                component="button"
                className="side-nav"
                label={shortName(repo)}
                leftSection={<IconFolder size={16} stroke={1.7} />}
                active={view.at === "project" && view.repo === repo}
                variant="subtle"
                rightSection={
                  <Tooltip label={`${repo} · ${st.tip}`}>
                    <span className="dot" data-tone={st.tone} />
                  </Tooltip>
                }
                onClick={() => setView({ at: "project", repo })}
              />
            );
          })}
        </Stack>
      </ScrollArea>

      {board.quotas.length ? (
        <div className="side-quota" aria-label="限额冷却">
          <Row gap={5} mb={4} wrap="nowrap">
            <IconAlertTriangle size={12} color="var(--warn)" style={{ flex: "none" }} />
            <Text size="xs" fw={600} c="var(--warn)">限额冷却中</Text>
          </Row>
          <Stack gap={4}>
            {board.quotas.map(({ account, until }) => {
              const hhmm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(until);
              return (
                <Row key={account} justify="space-between" wrap="nowrap" gap={6}>
                  <Text size="xs" c="dimmed" truncate>{`${account} · ${hhmm}`}</Text>
                  <Tooltip label="已切换账号或额度已恢复？点击清除该提供方的限额冷却">
                    <UnstyledButton
                      disabled={busy}
                      aria-label={`清除 ${account} 限额`}
                      onClick={() => void run(() => api.clearQuota(account), `已清除 ${account} 的限额冷却`)}
                    >
                      <Text size="xs" fw={600} c="indigo">已恢复</Text>
                    </UnstyledButton>
                  </Tooltip>
                </Row>
              );
            })}
          </Stack>
        </div>
      ) : null}

      <div className="side-footer">
        <Row justify="space-between" wrap="nowrap" gap={6}>
          <Tooltip label={toolTip}>
            <Row gap={7} wrap="nowrap" style={{ minWidth: 0 }}>
              <span className="dot" data-tone={toolTone} />
              <Text size="xs" fw={600} truncate>
                {pause === "all" ? "本机已暂停" : pause === "drain" ? `不接新单 ${board.used}/${machine.total ?? "∞"}` : `本机 ${board.used}/${machine.total ?? "∞"}`}
              </Text>
            </Row>
          </Tooltip>
          <Row gap={2} wrap="nowrap">
            {pause === "off" ? (
              <Menu position="top-end" withinPortal>
                <Menu.Target>
                  <Tooltip label="暂停本机">
                    <ActionIcon size="sm" variant="subtle" color="gray" loading={busy} aria-label="暂停本机">
                      <IconPlayerPause size={15} />
                    </ActionIcon>
                  </Tooltip>
                </Menu.Target>
                <Menu.Dropdown>
                  <Menu.Item onClick={() => setPause("drain", "已暂停接新单，进行中的单会继续完成")}>
                    <Text size="xs" fw={600}>暂停（不接新单）</Text>
                    <Text size="xs" c="dimmed">进行中的单继续完成，空出名额不接新单</Text>
                  </Menu.Item>
                  <Menu.Item onClick={() => setPause("all", "本机已全部暂停")}>
                    <Text size="xs" fw={600}>全部暂停</Text>
                    <Text size="xs" c="dimmed">不接新单，也不再启动或续接新会话</Text>
                  </Menu.Item>
                </Menu.Dropdown>
              </Menu>
            ) : (
              <Tooltip label={pause === "drain" ? "恢复本机：当前不接新单，点击恢复接新单" : "恢复本机：当前已全部暂停，点击恢复运行"}>
                <ActionIcon
                  size="sm"
                  variant="subtle"
                  color="yellow"
                  loading={busy}
                  aria-label="恢复本机"
                  onClick={() => setPause("off", "本机已恢复")}
                >
                  <IconPlayerPlay size={15} />
                </ActionIcon>
              </Tooltip>
            )}
            <Tooltip label="本机设置">
              <ActionIcon
                size="sm"
                variant={view.at === "settings" ? "light" : "subtle"}
                color={view.at === "settings" ? "indigo" : "gray"}
                aria-label="设置"
                onClick={() => setView({ at: "settings" })}
              >
                <IconSettings size={15} />
              </ActionIcon>
            </Tooltip>
          </Row>
        </Row>
        {machine.total === null ? null : (
          <Progress
            mt={8}
            size={3}
            radius="xl"
            value={(board.used / machine.total) * 100}
            color={pause === "all" ? "gray" : pause === "drain" ? "yellow" : "indigo"}
            aria-label={`名额用了 ${board.used} 个，共 ${machine.total} 个`}
          />
        )}
      </div>
    </nav>
  );
}
