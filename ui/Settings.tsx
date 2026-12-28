/** 本机设置，只管这台电脑。改了就存 */
import { ActionIcon, Badge, Button, Group as Row, Modal, NumberInput, ScrollArea, SegmentedControl, Select, Stack, Switch, Text, TextInput, Title, Tooltip, useMantineColorScheme } from "@mantine/core";
import { IconPlus, IconSettings, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import type { DesktopSettings, DesktopState } from "../shared/desktop.ts";
import { whenText } from "../shared/format.ts";
import { pauseModeSchema } from "../shared/settings.ts";
import { api, useAction, useLoad } from "./api.ts";
import { MODES } from "./Machine.tsx";
import { TOOLS } from "./model.ts";
import { InfoTip, Panel, Setting } from "./parts.tsx";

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
      <header className="page-header">
        <div className="drag" style={{ height: 10 }} />
        <Row gap={8} wrap="nowrap">
          <Title order={2} fz={19}>设置</Title>
          <InfoTip label="仅作用于本机，修改即自动保存。全队共用的开发流程请在左侧对应项目中修改。" />
        </Row>
      </header>
      <ScrollArea flex={1} scrollbarSize={7}>
        <Stack gap={16} p="24px 28px 40px" maw={740} mx="auto" w="100%">
          <Panel title="编程工具与本机">
            <Setting label="编程工具" hint="手上的单都合并或关闭、清理完后才能切换" error={tool.error}>
              <Row gap={8} wrap="nowrap">
                <Badge size="sm" variant="light" color={tool.error !== undefined ? "yellow" : tool.connected ? "teal" : "gray"}>
                  {tool.error !== undefined ? "未连接" : tool.connected ? "已连接" : "连接中"}
                </Badge>
                <Select
                  aria-label="会话开在哪里"
                  size="sm"
                  w={136}
                  data={Object.entries(TOOLS).map(([value, label]) => ({ value, label }))}
                  value={settings.tool}
                  allowDeselect={false}
                  disabled={off}
                  onChange={(v) => { if (v && v !== settings.tool) save({ tool: v as DesktopSettings["tool"] }); }}
                />
              </Row>
            </Setting>
            <Setting label="本机状态" hint="不接新单：进行中的单继续做到完成，空出名额不接新单；全部暂停：不接新单，也不再开新会话">
              <SegmentedControl
                aria-label="本机状态"
                size="xs"
                value={machine.pause}
                disabled={off}
                onChange={(v) => { const next = pauseModeSchema.safeParse(v); if (next.success && next.data !== machine.pause) saveMachine({ pause: next.data }); }}
                data={[
                  { value: "off", label: "运行中" },
                  { value: "drain", label: "不接新单" },
                  { value: "all", label: "全部暂停" },
                ]}
              />
            </Setting>
            <Setting label="并发上限" hint="所有项目合计同时最多做的单数。留空表示不限，此时每个项目需单独设上限">
              <NumberInput
                key={String(machine.total)}
                aria-label="同时最多做几张单"
                size="sm"
                w={136}
                min={1}
                allowDecimal={false}
                placeholder="不限"
                defaultValue={machine.total ?? ""}
                disabled={off}
                onBlur={(e) => { const total = parseInt(e.currentTarget.value, 10) || null; if (total !== machine.total) saveMachine({ total }); }}
              />
            </Setting>
            <Setting label="机器名" hint="写在认领评论中，公开仓库里其他人可见">
              <TextInput
                key={machine.name}
                aria-label="机器名"
                size="sm"
                w={200}
                placeholder={state.hostname}
                defaultValue={machine.name}
                disabled={off}
                onBlur={(e) => { const name = e.currentTarget.value.trim(); if (name !== machine.name) saveMachine({ name }); }}
              />
            </Setting>
            {state.board.quotas.length ? (
              <Setting label="限额冷却" hint="已在编程工具里切换账号或额度已恢复时，可清除对应提供方的冷却记录">
                <Stack gap={6} align="flex-end">
                  {state.board.quotas.map(({ account, until }) => {
                    const hhmm = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false }).format(until);
                    return (
                      <Row key={account} gap={8} wrap="nowrap">
                        <Badge size="sm" variant="light" color="yellow">{`${account} · 预计 ${hhmm} 恢复`}</Badge>
                        <Button
                          size="xs"
                          variant="default"
                          loading={busy}
                          onClick={() => void run(async () => { await api.clearQuota(account); await reload(); }, `已清除 ${account} 的限额冷却`)}
                        >
                          已恢复
                        </Button>
                      </Row>
                    );
                  })}
                </Stack>
              </Setting>
            ) : null}
          </Panel>

          <Panel
            title="项目"
            action={
              <Button size="xs" variant="light" leftSection={<IconPlus size={14} />} loading={adding} disabled={off} onClick={addProject}>
                添加项目
              </Button>
            }
          >
            {machine.projects.length ? machine.projects.map((p) => (
              <Setting key={p.repo} label={p.repo} sub={p.dir}>
                <Row gap={8} wrap="nowrap">
                  <Badge size="sm" variant="light" color={p.mode === "on" ? "teal" : p.mode === "dry" ? "yellow" : "gray"}>
                    {MODES.find((m) => m.value === p.mode)!.label}
                  </Badge>
                  <Tooltip label="项目设置">
                    <ActionIcon variant="default" size={30} aria-label={`设置 ${p.repo}`} onClick={() => openProject(p.repo)}>
                      <IconSettings size={15} />
                    </ActionIcon>
                  </Tooltip>
                  <Tooltip label="移除项目">
                    <ActionIcon variant="subtle" color="gray" size={30} disabled={off} aria-label={`移除 ${p.repo}`} onClick={() => setRemoving(p.repo)}>
                      <IconTrash size={15} />
                    </ActionIcon>
                  </Tooltip>
                </Row>
              </Setting>
            )) : (
              <Text size="xs" c="dimmed" py={18}>暂无项目，点击右上角添加本地代码目录。</Text>
            )}
          </Panel>

          <Panel title="应用偏好">
            <Setting label="外观">
              <SegmentedControl
                aria-label="外观"
                size="xs"
                value={colorScheme}
                onChange={(v) => setColorScheme(v as typeof colorScheme)}
                data={[{ value: "auto", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" }]}
              />
            </Setting>
            <Setting label="登录时启动" hint={login.data === undefined ? "安装打包版本后可开启。未运行时本机不会接单" : "未运行时本机不会接单"}>
              <Switch
                aria-label="登录电脑时启动"
                checked={login.data ?? false}
                disabled={login.data === undefined || busy}
                onChange={(e) => { const open = e.currentTarget.checked; void run(() => api.setLoginItem(open)).then(login.reload); }}
              />
            </Setting>
            <Setting label="待处理通知" hint="有单子需要你决定时发送系统通知">
              <Switch aria-label="有单子等我处理时通知" checked={settings.notify} disabled={off} onChange={(e) => save({ notify: e.currentTarget.checked })} />
            </Setting>
          </Panel>

          <Panel title="最近记录" padded>
            {state.log.length ? (
              <Stack gap={6}>
                {state.log.map((l, i) => (
                  <Row key={state.log.length - i} gap={12} wrap="nowrap" align="flex-start">
                    <Text size="xs" c="dimmed" w={84} flex="none">{whenText(l.at, Date.now())}</Text>
                    <Text size="xs" className="text report">{l.message}</Text>
                  </Row>
                ))}
              </Stack>
            ) : (
              <Text size="xs" c="dimmed">暂无记录</Text>
            )}
          </Panel>
        </Stack>
      </ScrollArea>

      <Modal opened={removing !== undefined} onClose={() => setRemoving(undefined)} title={`移除 ${removing ?? ""}`} centered size="sm">
        <Text size="sm">本机不再处理该项目，标签、PR、代码和团队设置均会保留。进行中的单子如需移交，请先点“换一台机器做”。</Text>
        <Row justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setRemoving(undefined)}>取消</Button>
          <Button color="red" onClick={() => { saveMachine({ projects: machine.projects.filter((p) => p.repo !== removing) }); setRemoving(undefined); }}>移除</Button>
        </Row>
      </Modal>
    </main>
  );
}
