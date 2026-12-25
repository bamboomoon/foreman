/** 本机设置，只管这台电脑。改了就存 */
import { ActionIcon, Badge, Button, Group as Row, Modal, NumberInput, ScrollArea, SegmentedControl, Select, Switch, Text, TextInput, Title, Tooltip, useMantineColorScheme } from "@mantine/core";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import type { DesktopSettings, DesktopState } from "../../shared/desktop.ts";
import { whenText } from "../../shared/format.ts";
import { api, useAction, useLoad } from "./api.ts";
import { MODES } from "./Machine.tsx";
import { TOOLS } from "./model.ts";
import { Setting } from "./parts.tsx";

export function Settings({ state, reload, openProject, addProject, adding }: { state: DesktopState; reload(): Promise<void>; openProject(repo: string): void; addProject(): void; adding: boolean }) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const { busy, run } = useAction();
  const login = useLoad("login", () => api.loginItem());
  const [removing, setRemoving] = useState<string>();
  const { settings, tool } = state;
  const { machine } = settings;
  const save = (change: Partial<DesktopSettings>) => void run(async () => { await api.saveSettings({ ...settings, ...change }); await reload(); });
  const saveMachine = (change: Partial<typeof machine>) => save({ machine: { ...machine, ...change } });
  const off = busy || state.broken !== undefined;
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <div style={{ padding: "0 32px 16px", borderBottom: "1px solid var(--line)" }}>
        <Title order={2} fz={22}>设置</Title>
        <Text size="sm" c="dimmed">只管这台电脑，改了就存。开发流程是全队共用的，在左边点项目去改。</Text>
      </div>
      <ScrollArea flex={1}>
        <div style={{ maxWidth: 784, padding: "8px 32px 40px" }}>
          <Section title="编程工具" />
          <Setting label="会话开在哪里" hint="一张单从头到尾用同一个工具，所以要等手上的单都收尾、工作树都归档了才能换" error={tool.error}>
            <Row gap={10}>
              <Badge variant="light" color={tool.error !== undefined ? "yellow" : tool.connected ? "teal" : "gray"}>{tool.error !== undefined ? "没连上" : tool.connected ? "已连接" : "正在连接"}</Badge>
              <Select aria-label="会话开在哪里" w={140} data={Object.entries(TOOLS).map(([value, label]) => ({ value, label }))} value={settings.tool} allowDeselect={false} disabled={off} onChange={(v) => { if (v && v !== settings.tool) save({ tool: v as DesktopSettings["tool"] }); }} />
            </Row>
          </Setting>
          <Setting label="同时最多做几张单" hint="所有项目加起来。空着表示不限，这时每个项目都要设上限">
            <NumberInput
              key={String(machine.total)} aria-label="同时最多做几张单" w={140} min={1} allowDecimal={false} placeholder="不限" defaultValue={machine.total ?? ""} disabled={off}
              onBlur={(e) => { const total = parseInt(e.currentTarget.value, 10) || null; if (total !== machine.total) saveMachine({ total }); }}
            />
          </Setting>
          <Setting label="机器名" hint="写在认领评论里。公开仓库里别人也看得到">
            <TextInput key={machine.name} aria-label="机器名" w={220} placeholder={state.hostname} defaultValue={machine.name} disabled={off} onBlur={(e) => { const name = e.currentTarget.value.trim(); if (name !== machine.name) saveMachine({ name }); }} />
          </Setting>

          <Section title="项目"><Button size="xs" variant="light" leftSection={<IconPlus size={14} />} loading={adding} disabled={off} onClick={addProject}>添加项目</Button></Section>
          {machine.projects.map((p) => (
            <Setting key={p.repo} label={p.repo} hint={p.dir}>
              <Row gap={8} wrap="nowrap">
                <Text size="sm" c="dimmed">{MODES.find((m) => m.value === p.mode)!.label}</Text>
                <Button variant="default" onClick={() => openProject(p.repo)}>设置</Button>
                <Tooltip label="移除"><ActionIcon variant="subtle" color="gray" disabled={off} aria-label={`移除 ${p.repo}`} onClick={() => setRemoving(p.repo)}><IconTrash size={16} /></ActionIcon></Tooltip>
              </Row>
            </Setting>
          ))}
          {machine.projects.length ? null : <Text size="sm" c="dimmed" py={16}>还没有项目，点“添加项目”选一个本地代码目录。</Text>}

          <Section title="这个软件" />
          <Setting label="外观"><SegmentedControl aria-label="外观" value={colorScheme} onChange={(v) => setColorScheme(v as typeof colorScheme)} data={[{ value: "auto", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" }]} /></Setting>
          <Setting label="登录电脑时启动" hint={login.data === undefined ? "装好安装包后才能设。没有运行时，这台电脑不会接单" : "没有运行时，这台电脑不会接单"}>
            <Switch aria-label="登录电脑时启动" checked={login.data ?? false} disabled={login.data === undefined || busy} onChange={(e) => { const open = e.currentTarget.checked; void run(() => api.setLoginItem(open)).then(login.reload); }} />
          </Setting>
          <Setting label="有单子等我处理时通知"><Switch aria-label="有单子等我处理时通知" checked={settings.notify} disabled={off} onChange={(e) => save({ notify: e.currentTarget.checked })} /></Setting>

          <Section title="最近记录" />
          {state.log.length ? state.log.map((l, i) => (
            <Row key={state.log.length - i} gap={12} wrap="nowrap" align="flex-start" py={3}><Text size="xs" c="dimmed" w={92} flex="none">{whenText(l.at, Date.now())}</Text><Text size="xs" className="text report">{l.message}</Text></Row>
          )) : <Text size="sm" c="dimmed">还没有记录。</Text>}
        </div>
      </ScrollArea>
      <Modal opened={removing !== undefined} onClose={() => setRemoving(undefined)} title={`移除 ${removing ?? ""}`} centered size="sm">
        <Text size="sm">这台电脑不再管它，标签、PR、代码和团队设置都留着。做到一半的单会停在那里，想让别的机器接着做，先点“换一台机器做”。</Text>
        <Row justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setRemoving(undefined)}>取消</Button>
          <Button color="red" onClick={() => { saveMachine({ projects: machine.projects.filter((p) => p.repo !== removing) }); setRemoving(undefined); }}>移除</Button>
        </Row>
      </Modal>
    </main>
  );
}

const Section = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <Row justify="space-between" pt={24} pb={6} mih={60} align="flex-end"><Text component="h3" fw={650} m={0}>{title}</Text>{children}</Row>
);
