import { ActionIcon, Badge, Group as Row, NavLink, Progress, ScrollArea, Stack, Text, Tooltip } from "@mantine/core";
import { IconBell, IconCircleCheck, IconClock, IconFolder, IconInbox, IconPlayerPause, IconPlayerPlay, IconProgress, IconSettings } from "@tabler/icons-react";
import { useState } from "react";
import type { View } from "./App.tsx";
import { GROUPS, TICKETS, type Group } from "./model.ts";

const ICONS = { attention: IconBell, working: IconProgress, queued: IconClock, done: IconCircleCheck };
const PROJECTS = [{ repo: "web", note: "" }, { repo: "api", note: "" }, { repo: "docs", note: "" }];
const count = (group?: Group) => TICKETS.filter((t) => !group || t.group === group).length;

export function Sidebar({ view, setView }: { view: View; setView(view: View): void }) {
  const [paused, setPaused] = useState(false);
  const item = (group?: Group) => {
    const Icon = group ? ICONS[group] : IconInbox;
    const n = count(group);
    return (
      <NavLink
        key={group ?? "all"} component="button" label={group ? GROUPS[group] : "全部"} leftSection={<Icon size={17} stroke={1.7} />}
        active={view.at === "tickets" && view.group === group} variant="light" py={6} style={{ borderRadius: 7 }}
        rightSection={group === "attention" && n ? <Badge size="sm" circle color="yellow" autoContrast>{n}</Badge> : <Text size="xs" c="dimmed">{n}</Text>}
        onClick={() => setView({ at: "tickets", ...(group && { group }) })}
      />
    );
  };
  return (
    <nav className="side" aria-label="主导航">
      <div className="drag" />
      <ScrollArea flex={1} scrollbarSize={6}>
        <Stack gap={2}>
          {item()}
          {(Object.keys(GROUPS) as Group[]).map(item)}
          <Text size="xs" c="dimmed" px={12} pt={18} pb={4}>项目</Text>
          {PROJECTS.map(({ repo, note }) => (
            <NavLink
              key={repo} component="button" label={repo} leftSection={<IconFolder size={17} stroke={1.7} />} py={6} variant="light" style={{ borderRadius: 7 }}
              active={view.at === "project" && view.repo === repo} rightSection={<Text size="xs" c="dimmed">{note}</Text>} onClick={() => setView({ at: "project", repo })}
            />
          ))}
        </Stack>
      </ScrollArea>
      <Stack gap={8} px={12} pt={12}>
        <Row justify="space-between" wrap="nowrap">
          <div>
            <Text size="sm" fw={600}>{paused ? "本机已暂停" : "本机 2/2"}</Text>
            <Text size="xs" c="dimmed">Alma 已连接</Text>
          </div>
          <Row gap={2} wrap="nowrap">
            <Tooltip label={paused ? "恢复：继续接新单" : "暂停：不接新单，正在跑的会跑完"}>
              <ActionIcon variant="subtle" color="gray" aria-label={paused ? "恢复本机" : "暂停本机"} onClick={() => setPaused(!paused)}>{paused ? <IconPlayerPlay size={17} /> : <IconPlayerPause size={17} />}</ActionIcon>
            </Tooltip>
            <Tooltip label="设置"><ActionIcon variant={view.at === "settings" ? "light" : "subtle"} color={view.at === "settings" ? "indigo" : "gray"} aria-label="设置" onClick={() => setView({ at: "settings" })}><IconSettings size={17} /></ActionIcon></Tooltip>
          </Row>
        </Row>
        <Progress size={4} value={100} color={paused ? "gray" : "indigo"} aria-label="名额用了 2 个，共 2 个" />
      </Stack>
    </nav>
  );
}
