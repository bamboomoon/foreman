/** 一个项目的开发流程：左边选步骤，右边改设置。现在只改内存里的示例。 */
import { ActionIcon, Badge, Button, Group as Row, NumberInput, ScrollArea, Select, Stack, Switch, Table, Tabs, Text, Title, Tooltip } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";

const MODELS = ["Claude Opus", "Claude Sonnet", "Claude Haiku"];
const LEVELS = ["低", "中", "高", "最高"];
interface Agent { model: string; level: string }
interface Flow {
  dev: Agent & { timeout: number };
  ci: { required: boolean; wait: number; conflicts: boolean; attempts: number };
  reviewers: Agent[];
  parallel: boolean;
  fix: boolean;
  /** 空的是回原会话 */
  rework: (Agent | null)[];
  archive: boolean;
}
const SAVED: Flow = {
  dev: { model: "Claude Sonnet", level: "高", timeout: 60 },
  ci: { required: true, wait: 30, conflicts: true, attempts: 5 },
  reviewers: [{ model: "Claude Opus", level: "高" }, { model: "Claude Sonnet", level: "高" }],
  parallel: true,
  fix: true,
  rework: [null, null, { model: "Claude Opus", level: "高" }, { model: "Claude Opus", level: "最高" }],
  archive: true,
};

const Setting = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <div className="setting">
    <div><Text size="sm" fw={600}>{label}</Text>{hint ? <Text size="xs" c="dimmed">{hint}</Text> : null}</div>
    <div style={{ flex: "none" }}>{children}</div>
  </div>
);
const AgentPicker = ({ name, value, onChange }: { name: string; value: Agent; onChange(agent: Agent): void }) => (
  <Row gap={8} wrap="nowrap">
    <Select aria-label={`${name}的模型`} w={160} size="sm" data={MODELS} value={value.model} allowDeselect={false} onChange={(model) => onChange({ ...value, model: model ?? value.model })} />
    <Select aria-label={`${name}的思考档位`} w={88} size="sm" data={LEVELS} value={value.level} allowDeselect={false} onChange={(level) => onChange({ ...value, level: level ?? value.level })} />
  </Row>
);
const Count = ({ label, value, unit, onChange }: { label: string; value: number; unit: string; onChange(n: number): void }) => (
  <NumberInput aria-label={label} w={120} min={1} allowDecimal={false} suffix={` ${unit}`} value={value} onChange={(v) => onChange(Number(v) || 1)} />
);
const replace = <T,>(list: T[], at: number, item: T) => list.map((x, i) => (i === at ? item : x));

export function FlowSettings({ repo }: { repo: string }) {
  const [saved, setSaved] = useState(SAVED);
  const [flow, setFlow] = useState(SAVED);
  const [paused, setPaused] = useState(false);
  const set = (change: Partial<Flow>) => setFlow({ ...flow, ...change });
  const changed = JSON.stringify(flow) !== JSON.stringify(saved);
  const { dev, ci, reviewers, rework } = flow;
  const step = (value: string, note: string) => (
    <Tabs.Tab value={value} py={12}><Text size="sm" fw={600}>{value}</Text><Text size="xs" c="dimmed">{note}</Text></Tabs.Tab>
  );
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <Row px={32} pb={16} justify="space-between" wrap="nowrap">
        <div>
          <Row gap={10}><Title order={2} fz={22}>{repo}</Title><Badge variant="light" color={paused ? "yellow" : "teal"}>{paused ? "已暂停" : "运行中"}</Badge></Row>
          <Text size="sm" c="dimmed">开发流程，全队共用。保存后各台机器下一轮生效。</Text>
        </div>
        <Row gap={8} wrap="nowrap">
          {changed ? <Button variant="subtle" color="gray" onClick={() => setFlow(saved)}>放弃修改</Button> : <Button variant="default" onClick={() => setPaused(!paused)}>{paused ? "恢复流程" : "暂停流程"}</Button>}
          <Button disabled={!changed} onClick={() => { setSaved(flow); notifications.show({ message: "已保存（示例，没有真的写进设置 Issue）", color: "teal" }); }}>保存</Button>
        </Row>
      </Row>
      <Tabs orientation="vertical" defaultValue="审核" flex={1} mih={0} styles={{ root: { borderTop: "1px solid var(--line)" }, list: { width: 220, paddingTop: 12 }, tabLabel: { textAlign: "left" } }}>
        <Tabs.List>
          {step("开发", `${dev.model} · ${dev.level}`)}
          {step("CI 和冲突", ci.required ? "必须通过" : "不要求")}
          {step("审核", reviewers.length ? `${reviewers.length} 个审核者` : "不审核")}
          {step("修改", flow.fix ? `最多返工 ${rework.length} 次` : "不自动修改")}
          {step("收尾", "由你合并")}
        </Tabs.List>
        <ScrollArea flex={1} px={32} py={12}>
          <div style={{ maxWidth: 720 }}>
            <Tabs.Panel value="开发">
              <Setting label="模型"><AgentPicker name="开发" value={dev} onChange={(a) => set({ dev: { ...dev, ...a } })} /></Setting>
              <Setting label="超时" hint="这么久没有动静就停掉"><Count label="超时" unit="分钟" value={dev.timeout} onChange={(timeout) => set({ dev: { ...dev, timeout } })} /></Setting>
            </Tabs.Panel>
            <Tabs.Panel value="CI 和冲突">
              <Setting label="CI 必须通过"><Switch aria-label="CI 必须通过" checked={ci.required} onChange={(e) => set({ ci: { ...ci, required: e.currentTarget.checked } })} /></Setting>
              {ci.required ? <Setting label="等 CI 出现" hint="过了这么久还没有 CI 就停下找你"><Count label="等 CI 出现" unit="分钟" value={ci.wait} onChange={(wait) => set({ ci: { ...ci, wait } })} /></Setting> : null}
              <Setting label="自动解决冲突" hint="关掉后，有冲突就停下找你"><Switch aria-label="自动解决冲突" checked={ci.conflicts} onChange={(e) => set({ ci: { ...ci, conflicts: e.currentTarget.checked } })} /></Setting>
              <Setting label="连续没修好就停" hint="CI 失败和冲突合在一起数"><Count label="连续没修好就停" unit="次" value={ci.attempts} onChange={(attempts) => set({ ci: { ...ci, attempts } })} /></Setting>
            </Tabs.Panel>
            <Tabs.Panel value="审核">
              {reviewers.map((r, i) => (
                <Setting key={i} label={`审核者 ${i + 1}`}>
                  <Row gap={8} wrap="nowrap">
                    <AgentPicker name={`审核者 ${i + 1}`} value={r} onChange={(a) => set({ reviewers: replace(reviewers, i, a) })} />
                    <Tooltip label="删除"><ActionIcon variant="subtle" color="gray" aria-label={`删除审核者 ${i + 1}`} onClick={() => set({ reviewers: reviewers.filter((_, k) => k !== i) })}><IconTrash size={16} /></ActionIcon></Tooltip>
                  </Row>
                </Setting>
              ))}
              <Button my={12} variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={() => set({ reviewers: [...reviewers, { model: "Claude Sonnet", level: "高" }] })}>添加审核者</Button>
              {reviewers.length > 1 ? <Setting label="同时审核" hint="关掉就一个审完再审下一个。全部通过才算过"><Switch aria-label="同时审核" checked={flow.parallel} onChange={(e) => set({ parallel: e.currentTarget.checked })} /></Setting> : null}
              {reviewers.length ? null : <Text size="sm" c="dimmed">没有审核者，CI 通过就算完成。</Text>}
            </Tabs.Panel>
            <Tabs.Panel value="修改">
              <Setting label="自动修改" hint="关掉后，审核不过、CI 失败或有冲突就停下找你"><Switch aria-label="自动修改" checked={flow.fix} onChange={(e) => set({ fix: e.currentTarget.checked })} /></Setting>
              {flow.fix ? (
                <Stack gap={10} mt={12}>
                  <Table verticalSpacing="sm">
                    <Table.Thead><Table.Tr><Table.Th>审核不过</Table.Th><Table.Th>谁来改</Table.Th><Table.Th>模型</Table.Th><Table.Th /></Table.Tr></Table.Thead>
                    <Table.Tbody>
                      {rework.map((r, i) => (
                        <Table.Tr key={i}>
                          <Table.Td>{`第 ${i + 1} 次`}</Table.Td>
                          <Table.Td><Select aria-label={`第 ${i + 1} 次谁来改`} w={120} data={["原会话", "新会话"]} value={r ? "新会话" : "原会话"} allowDeselect={false} onChange={(v) => set({ rework: replace(rework, i, v === "新会话" ? { model: "Claude Opus", level: "高" } : null) })} /></Table.Td>
                          <Table.Td>{r ? <AgentPicker name={`第 ${i + 1} 次`} value={r} onChange={(a) => set({ rework: replace(rework, i, a) })} /> : <Text size="sm" c="dimmed">沿用原来的</Text>}</Table.Td>
                          <Table.Td><ActionIcon variant="subtle" color="gray" disabled={rework.length === 1} aria-label={`删除第 ${i + 1} 次`} onClick={() => set({ rework: rework.filter((_, k) => k !== i) })}><IconTrash size={16} /></ActionIcon></Table.Td>
                        </Table.Tr>
                      ))}
                    </Table.Tbody>
                  </Table>
                  <Row justify="space-between"><Text size="xs" c="dimmed">用完后再不过，就停下找你。</Text><Button variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={() => set({ rework: [...rework, null] })}>再加一次</Button></Row>
                </Stack>
              ) : null}
            </Tabs.Panel>
            <Tabs.Panel value="收尾">
              <Setting label="归档工作树" hint="PR 合并或关闭后归档。有没推送的代码时不归档"><Switch aria-label="归档工作树" checked={flow.archive} onChange={(e) => set({ archive: e.currentTarget.checked })} /></Setting>
              <Text size="sm" c="dimmed" pt={12}>Foreman 不会自动合并 PR。</Text>
            </Tabs.Panel>
          </div>
        </ScrollArea>
      </Tabs>
    </main>
  );
}
