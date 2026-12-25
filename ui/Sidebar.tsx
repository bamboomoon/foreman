import { ActionIcon, Badge, Group as Row, NavLink, Progress, ScrollArea, Stack, Text, Tooltip } from "@mantine/core";
import { IconBell, IconCalendarClock, IconCircleCheck, IconClock, IconFolder, IconInbox, IconPlayerPause, IconPlayerPlay, IconProgress, IconSettings } from "@tabler/icons-react";
import appIcon from "../assets/icon.svg";
import type { Card, Column } from "../shared/board.ts";
import type { DesktopState } from "../shared/desktop.ts";
import type { View } from "./App.tsx";
import { api, useAction } from "./api.ts";
import { GROUPS, shortName, TOOLS } from "./model.ts";

const ICONS = { attention: IconBell, working: IconProgress, queued: IconClock, done: IconCircleCheck };

export function Sidebar({ state, cards, view, setView }: { state: DesktopState; cards: Card[]; view: View; setView(view: View): void }) {
  const { busy, run } = useAction();
  const { settings, board, problems, tool } = state;
  const { machine } = settings;
  const { paused } = machine;
  const item = (group?: Column) => {
    const Icon = group ? ICONS[group] : IconInbox;
    const n = cards.filter((c) => !group || c.column === group).length;
    return (
      <NavLink
        key={group ?? "all"} component="button" label={group ? GROUPS[group] : "全部"} leftSection={<Icon size={17} stroke={1.7} />}
        active={view.at === "tickets" && view.group === group} variant="light" py={6} style={{ borderRadius: 7 }}
        rightSection={group === "attention" && n ? <Badge size="sm" circle color="yellow" autoContrast>{n}</Badge> : <Text size="xs" c="dimmed">{n}</Text>}
        onClick={() => setView({ at: "tickets", ...(group && { group }) })}
      />
    );
  };
  const note = (repo: string, mode: string) =>
    problems.some((p) => p.repo === repo) ? "有问题" : mode === "off" ? "停用" : mode === "dry" ? "试跑" : board.projects.find((p) => p.repo === repo)?.paused ? "已暂停" : "";
  const connected = tool.error !== undefined ? "没连上" : tool.connected ? "已连接" : "正在连接";
  return (
    <nav className="side" aria-label="主导航">
      <div className="drag" />
      <Row gap={8} px={10} pb={10} wrap="nowrap">
        <img src={appIcon} alt="" width={22} height={22} />
        <Text size="sm" fw={650}>Foreman</Text>
      </Row>
      <ScrollArea flex={1} scrollbarSize={6}>
        <Stack gap={2}>
          {item()}
          {(Object.keys(GROUPS) as Column[]).map(item)}
          {board.jobs.length ? (
            <NavLink
              component="button" label="定时任务" leftSection={<IconCalendarClock size={17} stroke={1.7} />} py={6} variant="light" style={{ borderRadius: 7 }}
              active={view.at === "jobs"} rightSection={<Text size="xs" c="dimmed">{board.jobs.length}</Text>} onClick={() => setView({ at: "jobs" })}
            />
          ) : null}
          {machine.projects.length ? <Text size="xs" c="dimmed" px={12} pt={18} pb={4}>项目</Text> : null}
          {machine.projects.map(({ repo, mode }) => (
            <NavLink
              key={repo} component="button" label={shortName(repo)} title={repo} leftSection={<IconFolder size={17} stroke={1.7} />} py={6} variant="light" style={{ borderRadius: 7 }}
              active={view.at === "project" && view.repo === repo} rightSection={<Text size="xs" c="dimmed">{note(repo, mode)}</Text>} onClick={() => setView({ at: "project", repo })}
            />
          ))}
        </Stack>
      </ScrollArea>
      <Stack gap={8} px={12} pt={12}>
        <Row justify="space-between" wrap="nowrap">
          <div>
            <Text size="sm" fw={600}>{paused ? "本机已暂停" : `本机 ${board.used}/${machine.total ?? "不限"}`}</Text>
            <Text size="xs" c={tool.error !== undefined ? "var(--warn)" : "dimmed"}>{`${TOOLS[settings.tool]} ${connected}`}</Text>
          </div>
          <Row gap={2} wrap="nowrap">
            <Tooltip label={paused ? "恢复：继续接新单" : "暂停：不接新单，正在跑的会跑完"}>
              <ActionIcon variant="subtle" color="gray" loading={busy} aria-label={paused ? "恢复本机" : "暂停本机"} onClick={() => void run(() => api.saveSettings({ ...settings, machine: { ...machine, paused: !paused } }))}>{paused ? <IconPlayerPlay size={17} /> : <IconPlayerPause size={17} />}</ActionIcon>
            </Tooltip>
            <Tooltip label="设置"><ActionIcon variant={view.at === "settings" ? "light" : "subtle"} color={view.at === "settings" ? "indigo" : "gray"} aria-label="设置" onClick={() => setView({ at: "settings" })}><IconSettings size={17} /></ActionIcon></Tooltip>
          </Row>
        </Row>
        {machine.total === null ? null : <Progress size={4} value={(board.used / machine.total) * 100} color={paused ? "gray" : "indigo"} aria-label={`名额用了 ${board.used} 个，共 ${machine.total} 个`} />}
      </Stack>
    </nav>
  );
}
