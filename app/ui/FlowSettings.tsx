/** 一个项目：全队共用的开发流程，和它在这台电脑上怎么跑 */
import { ActionIcon, Alert, Badge, Button, Center, Group as Row, Loader, ScrollArea, Select, Stack, Switch, Table, Tabs, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconPlus, IconTrash } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import type { DesktopState, TeamState } from "../../shared/desktop.ts";
import { agentText } from "../../shared/format.ts";
import { teamSchema, type AgentChoice, type ProjectEntry, type Team } from "../../shared/settings.ts";
import { AgentPicker, Models } from "./AgentPicker.tsx";
import { api, useAction, useLoad } from "./api.ts";
import { JobSettings } from "./JobSettings.tsx";
import { Machine, MODES } from "./Machine.tsx";
import { Count, Setting } from "./parts.tsx";
import { Prompt } from "./Prompt.tsx";

type Ready = Extract<TeamState, { status: "ready" }>;
interface Props { project: ProjectEntry; state: DesktopState; reload(): Promise<void>; setDirty(dirty: boolean): void }

const replace = <T,>(list: T[], at: number, item: T) => list.map((x, i) => (i === at ? item : x));
const agentOf = ({ model, thinking, mode }: AgentChoice): AgentChoice => ({ model, ...(thinking && { thinking }), ...(mode && { mode }) });
/** 没选的项要去掉，不能留着旧值 */
function withAgent<T extends AgentChoice>(from: T, agent: AgentChoice): T {
  const { thinking: _t, mode: _m, ...rest } = from;
  return { ...rest, ...agent } as T;
}
function withPrompt<T extends { prompt?: string | undefined }>(from: T, prompt: string | undefined): T {
  const { prompt: _p, ...rest } = from;
  return { ...rest, ...(prompt !== undefined && { prompt }) } as T;
}

export function FlowSettings(props: Props) {
  const { project } = props;
  const team = useLoad(`${project.repo} ${project.issue}`, () => api.readTeam(project.repo));
  const error = team.error ?? (team.data?.status === "invalid" ? team.data.error : undefined);
  if (team.data?.status === "ready") return <Flow key={team.data.revision} {...props} loaded={team.data} reloadTeam={team.reload} />;
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <Title order={2} fz={22} px={32}>{project.repo}</Title>
      {error === undefined ? <Center flex={1}><Loader size="sm" /></Center> : (
        <ScrollArea flex={1}><div style={{ maxWidth: 784, padding: "16px 32px" }}>
          <Alert color="red" icon={<IconAlertTriangle />} title="读不出团队设置"><Text size="sm" className="text">{error}</Text><Button mt={10} size="xs" variant="default" onClick={team.reload}>重新读</Button></Alert>
          <Machine {...props} />
        </div></ScrollArea>
      )}
    </main>
  );
}

function Flow({ loaded, reloadTeam, ...props }: Props & { loaded: Ready; reloadTeam(): void }) {
  const { project, reload, setDirty } = props;
  const [{ values: saved, revision }, setSaved] = useState(loaded);
  const [draft, setDraft] = useState(saved);
  const [conflict, setConflict] = useState(false);
  const { busy, run } = useAction();
  const models = useLoad(props.state.settings.tool + props.state.tool.connected, () => api.models());
  const changed = JSON.stringify(draft) !== JSON.stringify(saved);
  useEffect(() => setDirty(changed), [changed, setDirty]);

  const checked = teamSchema.safeParse(draft);
  const errors = new Map(checked.success ? [] : checked.error.issues.toReversed().map((i) => [i.path.join("."), i.message]));
  const set = (change: Partial<Team>) => setDraft((d) => ({ ...d, ...change }));
  const { dev, reviewers, rework } = draft;
  const setRework = (change: Partial<Team["rework"]>) => set({ rework: { ...rework, ...change } });
  const setReviewer = (at: number, reviewer: Team["reviewers"][number]) => set({ reviewers: replace(reviewers, at, reviewer) });
  const save = (values: Team, done: string) => run(async () => {
    const result = await api.saveTeam(project.repo, revision, values);
    setConflict(result.status === "conflict");
    if (result.status === "conflict") throw new Error("别人刚改过这份设置，没有保存");
    setSaved({ status: "ready", revision: result.revision, values: result.values });
    setDraft(result.values);
    await reload();
  }, done);
  const addReviewer = () => {
    let n = reviewers.length + 1;
    while (reviewers.some((r) => r.id === `reviewer-${n}`)) n++;
    const last = reviewers.at(-1);
    set({ reviewers: [...reviewers, { id: `reviewer-${n}`, ...agentOf(last ?? dev), timeoutMinutes: last?.timeoutMinutes ?? 60 }] });
  };

  const step = (value: string, note: string, paths: string[] = []) => (
    <Tabs.Tab value={value} py={12}>
      <Text size="sm" fw={600}>{value}</Text>
      <Text size="xs" c={[...errors.keys()].some((k) => paths.some((p) => k.startsWith(p))) ? "red" : "dimmed"} truncate maw={190}>{[...errors.keys()].some((k) => paths.some((p) => k.startsWith(p))) ? "有没填对的" : note}</Text>
    </Tabs.Tab>
  );
  const status = project.mode !== "on" ? { color: "gray", label: MODES.find((m) => m.value === project.mode)!.label } : saved.paused ? { color: "yellow", label: "已暂停" } : { color: "teal", label: "运行中" };
  return (
    <Models value={models.data}>
      <main className="page">
        <div className="drag" style={{ height: 16 }} />
        <Row px={32} pb={16} justify="space-between" wrap="nowrap">
          <div>
            <Row gap={10}><Title order={2} fz={22} className="text">{project.repo}</Title><Badge variant="light" color={status.color}>{status.label}</Badge></Row>
            <Text size="sm" c="dimmed">开发流程和定时任务全队共用，保存后各台机器下一轮生效。“本机”那一栏只管这台电脑。</Text>
          </div>
          <Row gap={8} wrap="nowrap">
            {changed ? <Button variant="subtle" color="gray" disabled={busy} onClick={() => setDraft(saved)}>放弃修改</Button>
              : <Button variant="default" disabled={busy} onClick={() => void save({ ...saved, paused: !saved.paused }, saved.paused ? "流程已恢复" : "流程已暂停，正在跑的会跑完")}>{saved.paused ? "恢复流程" : "暂停流程"}</Button>}
            <Button disabled={!changed || !checked.success} loading={busy} onClick={() => { if (checked.success) void save(checked.data, "已保存"); }}>保存</Button>
          </Row>
        </Row>
        {conflict ? <Alert color="yellow" mx={32} mb={16} title="别人刚改过这份设置，你的没有保存"><Row justify="space-between"><Text size="sm">重新加载会丢掉你这次的修改。</Text><Button size="xs" variant="default" onClick={reloadTeam}>重新加载</Button></Row></Alert> : null}
        {models.error ? <Alert color="yellow" mx={32} mb={16}>{`读不到本机的模型，暂时不能换模型：${models.error}`}</Alert> : null}
        <Tabs orientation="vertical" defaultValue={project.mode === "on" ? "开发" : "本机"} flex={1} mih={0} styles={{ root: { borderTop: "1px solid var(--line)" }, list: { width: 220, paddingTop: 12 }, tabLabel: { textAlign: "left" } }}>
          <Tabs.List>
            {step("开发", agentText(dev), ["dev", "trunk", "retries"])}
            {step("CI 和冲突", draft.requireCi ? "必须通过" : "不要求", ["ci", "fixAttempts"])}
            {step("审核", reviewers.length ? `${reviewers.length} 个审核者` : "不审核", ["reviewers"])}
            {step("修改", rework.enabled ? `最多返工 ${rework.rows.length} 次` : "不自动修改", ["rework"])}
            {step("收尾", "由你合并")}
            {step("定时任务", draft.jobs.length ? `${draft.jobs.filter((j) => j.enabled).length}/${draft.jobs.length} 个启用` : "没有", ["jobs"])}
            {step("本机", MODES.find((m) => m.value === project.mode)!.label)}
          </Tabs.List>
          <ScrollArea flex={1} px={32} py={12}>
            <div style={{ maxWidth: 780 }}>
              <Tabs.Panel value="开发">
                <Setting label="模型" error={errors.get("dev.model")}><AgentPicker name="开发" value={agentOf(dev)} onChange={(a) => set({ dev: withAgent(dev, a) })} /></Setting>
                <Setting label="超时" hint="这么久没有动静就停掉" error={errors.get("dev.timeoutMinutes")}><Count label="超时" unit="分钟" value={dev.timeoutMinutes} onChange={(timeoutMinutes) => set({ dev: { ...dev, timeoutMinutes } })} /></Setting>
                <Prompt step="dev" value={dev.prompt} error={errors.get("dev.prompt")} onChange={(prompt) => set({ dev: withPrompt(dev, prompt) })} />
                <Setting label="基准分支" hint="从它开始开发，PR 最后也合入它" error={errors.get("trunk")}><TextInput aria-label="基准分支" w={180} value={draft.trunk} onChange={(e) => set({ trunk: e.currentTarget.value })} /></Setting>
                <Setting label="失败重试" hint="会话崩溃或审核没给结论时，再试几次" error={errors.get("retries")}><Count label="失败重试" unit="次" value={draft.retries} onChange={(retries) => set({ retries })} /></Setting>
              </Tabs.Panel>
              <Tabs.Panel value="CI 和冲突">
                <Setting label="CI 必须通过"><Switch aria-label="CI 必须通过" checked={draft.requireCi} onChange={(e) => set({ requireCi: e.currentTarget.checked })} /></Setting>
                {draft.requireCi ? <Setting label="等 CI 出现" hint="过了这么久还没有 CI 就停下找你" error={errors.get("ciGraceMinutes")}><Count label="等 CI 出现" unit="分钟" value={draft.ciGraceMinutes} onChange={(ciGraceMinutes) => set({ ciGraceMinutes })} /></Setting> : null}
                <Setting label="自动解决冲突" hint="关掉后，有冲突就停下找你。要开着“自动修改”才有效"><Switch aria-label="自动解决冲突" checked={draft.fixConflicts} onChange={(e) => set({ fixConflicts: e.currentTarget.checked })} /></Setting>
                {rework.enabled ? <Setting label="连续没修好就停" hint="CI 失败和冲突合在一起数，进了审核或你评论过就重新数" error={errors.get("fixAttempts")}><Count label="连续没修好就停" unit="次" value={draft.fixAttempts} onChange={(fixAttempts) => set({ fixAttempts })} /></Setting> : null}
              </Tabs.Panel>
              <Tabs.Panel value="审核">
                {errors.get("reviewers") ? <Text size="sm" c="red" role="alert">{errors.get("reviewers")}</Text> : null}
                {reviewers.length > 1 ? <Setting label="同时审核" hint="关掉就一个审完再审下一个。全部通过才算过"><Switch aria-label="同时审核" checked={draft.reviewInParallel} onChange={(e) => set({ reviewInParallel: e.currentTarget.checked })} /></Setting> : null}
                {reviewers.map((r, i) => (
                  <section key={i} className="group" aria-label={`审核者 ${i + 1}`}>
                    <Setting label={`审核者 ${i + 1}`} hint="改名后按新的审核者算" error={errors.get(`reviewers.${i}.id`)}>
                      <Row gap={8} wrap="nowrap">
                        <TextInput aria-label={`审核者 ${i + 1} 的名字`} w={180} value={r.id} onChange={(e) => setReviewer(i, { ...r, id: e.currentTarget.value })} />
                        <Tooltip label="删除"><ActionIcon variant="subtle" color="gray" aria-label={`删除审核者 ${i + 1}`} onClick={() => set({ reviewers: reviewers.filter((_, k) => k !== i) })}><IconTrash size={16} /></ActionIcon></Tooltip>
                      </Row>
                    </Setting>
                    <Setting label="模型" error={errors.get(`reviewers.${i}.model`)}><AgentPicker name={`审核者 ${i + 1}`} value={agentOf(r)} onChange={(a) => setReviewer(i, withAgent(r, a))} /></Setting>
                    <Setting label="超时" error={errors.get(`reviewers.${i}.timeoutMinutes`)}><Count label={`审核者 ${i + 1} 的超时`} unit="分钟" value={r.timeoutMinutes} onChange={(timeoutMinutes) => setReviewer(i, { ...r, timeoutMinutes })} /></Setting>
                    <Prompt step="review" value={r.prompt} error={errors.get(`reviewers.${i}.prompt`)} onChange={(prompt) => setReviewer(i, withPrompt(r, prompt))} />
                  </section>
                ))}
                {reviewers.length ? null : <Text size="sm" c="dimmed" pt={12}>没有审核者，CI 通过就算完成。</Text>}
                <Button my={12} variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={addReviewer}>添加审核者</Button>
              </Tabs.Panel>
              <Tabs.Panel value="修改">
                <Setting label="自动修改" hint="关掉后，审核不过、CI 失败或有冲突就停下找你，也不处理人工评论"><Switch aria-label="自动修改" checked={rework.enabled} onChange={(e) => setRework({ enabled: e.currentTarget.checked })} /></Setting>
                {rework.enabled ? (
                  <>
                    <Stack gap={10} my={12}>
                      <Table verticalSpacing="sm">
                        <Table.Thead><Table.Tr><Table.Th>审核不过</Table.Th><Table.Th>谁来改</Table.Th><Table.Th>模型</Table.Th><Table.Th /></Table.Tr></Table.Thead>
                        <Table.Tbody>
                          {rework.rows.map((r, i) => (
                            <Table.Tr key={i}>
                              <Table.Td>{`第 ${i + 1} 次`}</Table.Td>
                              <Table.Td><Select aria-label={`第 ${i + 1} 次谁来改`} w={110} data={[{ value: "original", label: "原会话" }, { value: "new", label: "新会话" }]} value={r.session} allowDeselect={false} onChange={(v) => { if (v !== r.session) setRework({ rows: replace(rework.rows, i, v === "new" ? { session: "new", agent: agentOf(dev) } : { session: "original" }) }); }} /></Table.Td>
                              <Table.Td>{r.session === "new" ? <AgentPicker name={`第 ${i + 1} 次`} value={r.agent} onChange={(agent) => setRework({ rows: replace(rework.rows, i, { session: "new", agent }) })} /> : <Text size="sm" c="dimmed">沿用原来的</Text>}</Table.Td>
                              <Table.Td><ActionIcon variant="subtle" color="gray" disabled={rework.rows.length === 1} aria-label={`删除第 ${i + 1} 次`} onClick={() => setRework({ rows: rework.rows.filter((_, k) => k !== i) })}><IconTrash size={16} /></ActionIcon></Table.Td>
                            </Table.Tr>
                          ))}
                        </Table.Tbody>
                      </Table>
                      <Row justify="space-between"><Text size="xs" c="dimmed">用完后再不过，就停下找你。</Text><Button variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={() => setRework({ rows: [...rework.rows, { session: "original" }] })}>再加一次</Button></Row>
                    </Stack>
                    <Setting label="超时" hint="这么久没有动静就停掉" error={errors.get("rework.timeoutMinutes")}><Count label="修改的超时" unit="分钟" value={rework.timeoutMinutes} onChange={(timeoutMinutes) => setRework({ timeoutMinutes })} /></Setting>
                    <Prompt step="rework" value={rework.prompt} error={errors.get("rework.prompt")} onChange={(prompt) => set({ rework: withPrompt(rework, prompt) })} />
                  </>
                ) : null}
              </Tabs.Panel>
              <Tabs.Panel value="收尾">
                <Setting label="归档工作树" hint="PR 合并或关闭后归档。有没推送的代码时不归档"><Switch aria-label="归档工作树" checked={draft.archive} onChange={(e) => set({ archive: e.currentTarget.checked })} /></Setting>
                <Text size="sm" c="dimmed" pt={12}>Foreman 不会自动合并 PR。</Text>
              </Tabs.Panel>
              <Tabs.Panel value="定时任务"><JobSettings jobs={draft.jobs} agent={dev} trunk={draft.trunk} hasIssue={project.issue !== undefined} errors={errors} onChange={(jobs) => set({ jobs })} /></Tabs.Panel>
              <Tabs.Panel value="本机"><Machine {...props} locked={changed} /></Tabs.Panel>
            </div>
          </ScrollArea>
        </Tabs>
      </main>
    </Models>
  );
}
