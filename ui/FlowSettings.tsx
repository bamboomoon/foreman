/** 一个项目：全队共用的开发流程，和它在这台电脑上怎么跑 */
import { ActionIcon, Alert, Badge, Button, Center, Group as Row, Loader, Menu, ScrollArea, Select, Stack, Switch, Table, Tabs, Text, TextInput, Title, Tooltip } from "@mantine/core";
import { IconAlertTriangle, IconPlayerPause, IconPlayerPlay, IconPlus, IconTrash, IconX } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import type { DesktopState, TeamState } from "../shared/desktop.ts";
import { agentText } from "../shared/format.ts";
import { DEFAULT_PROMPTS } from "../shared/prompts.ts";
import { activeReviewers, teamSchema, type AgentChoice, type ProjectEntry, type Team } from "../shared/settings.ts";
import { AgentPicker, Models } from "./AgentPicker.tsx";
import { api, useAction, useLoad } from "./api.ts";
import { JobSettings } from "./JobSettings.tsx";
import { Machine, MODES } from "./Machine.tsx";
import { Count, InfoTip, Panel, Setting } from "./parts.tsx";
import { Prompt } from "./Prompt.tsx";
import { TriageSettings } from "./TriageSettings.tsx";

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
function withFallback<T extends { fallback?: (AgentChoice & { prompt?: string | undefined }) | undefined }>(from: T, fallback: (AgentChoice & { prompt?: string | undefined }) | undefined): T {
  const { fallback: _f, ...rest } = from;
  return { ...rest, ...(fallback !== undefined && { fallback }) } as T;
}

export function FlowSettings(props: Props) {
  const { project } = props;
  const team = useLoad(`${project.repo} ${project.issue}`, () => api.readTeam(project.repo));
  const error = team.error ?? (team.data?.status === "invalid" ? team.data.error : undefined);
  if (team.data?.status === "ready") return <Flow key={team.data.revision} {...props} loaded={team.data} reloadTeam={team.reload} />;
  return (
    <main className="page">
      <header className="page-header">
        <div className="drag" style={{ height: 10 }} />
        <Title order={2} fz={19} className="text">{project.repo}</Title>
      </header>
      {error === undefined ? <Center flex={1}><Loader size="sm" /></Center> : (
        <ScrollArea flex={1}>
          <Stack gap={16} p="24px 28px 40px" maw={740} mx="auto" w="100%">
            <Alert color="red" radius="md" icon={<IconAlertTriangle size={17} />} title="读不出团队设置">
              <Text size="sm" className="text">{error}</Text>
              <Button mt={10} size="xs" variant="default" onClick={team.reload}>重新读</Button>
            </Alert>
            <Machine {...props} />
          </Stack>
        </ScrollArea>
      )}
    </main>
  );
}

function reviewStatus(team: Team) {
  const total = team.reviewers.length;
  if (!team.reviewEnabled) return { note: "关闭", sub: total ? `已关闭，以下 ${total} 个审核者配置已保留` : "已关闭" };
  if (!total) return { note: "不审核" };
  const active = activeReviewers(team).length;
  if (!active) return { note: "全部暂停", sub: "审核者已全部暂停，将跳过审核" };
  return { note: `${active}/${total} 参与` };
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
  const { dev, inactiveDevs, reviewers, rework } = draft;
  const review = reviewStatus(draft);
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
    set({ reviewers: [...reviewers, { id: `reviewer-${n}`, paused: false, ...agentOf(last ?? dev), timeoutMinutes: last?.timeoutMinutes ?? 60 }] });
  };

  const step = (value: string, note: string, paths: string[] = []) => {
    const bad = [...errors.keys()].some((k) => paths.some((p) => k.startsWith(p)));
    return (
      <Tabs.Tab value={value} className="flow-tab">
        <Text size="sm" fw={600}>{value}</Text>
        <Text size="xs" c={bad ? "red" : "dimmed"} truncate maw={164}>{bad ? "有误" : note}</Text>
      </Tabs.Tab>
    );
  };
  const status = project.mode !== "on"
    ? { color: "gray", label: MODES.find((m) => m.value === project.mode)!.label }
    : saved.pause === "all"
      ? { color: "yellow", label: "已暂停" }
      : saved.pause === "drain"
        ? { color: "yellow", label: "不接新单" }
        : { color: "teal", label: "运行中" };

  return (
    <Models value={models.data}>
      <main className="page">
        <header className="page-header">
          <div className="drag" style={{ height: 10 }} />
          <Row justify="space-between" wrap="nowrap" align="center" gap={16}>
            <Row gap={8} wrap="nowrap">
              <Title order={2} fz={19} className="text">{project.repo}</Title>
              <Badge size="sm" variant="light" color={status.color}>{status.label}</Badge>
              <InfoTip label="开发流程和定时任务全队共用，保存后各台机器下一轮生效。“本机”一栏只管这台电脑。" />
            </Row>
            <Row gap={8} wrap="nowrap">
              {changed ? (
                <Button size="xs" variant="subtle" color="gray" disabled={busy} onClick={() => setDraft(saved)}>放弃修改</Button>
              ) : saved.pause === "off" ? (
                <Menu position="bottom-end" withinPortal>
                  <Menu.Target>
                    <Button size="xs" variant="default" disabled={busy}>暂停流程</Button>
                  </Menu.Target>
                  <Menu.Dropdown>
                    <Menu.Item onClick={() => void save({ ...saved, pause: "drain" }, "流程已暂停（不接新单），进行中的单会继续完成")}>
                      <Text size="xs" fw={600}>暂停（不接新单）</Text>
                      <Text size="xs" c="dimmed">进行中的单继续完成，空出名额不接新单</Text>
                    </Menu.Item>
                    <Menu.Item onClick={() => void save({ ...saved, pause: "all" }, "流程已全部暂停")}>
                      <Text size="xs" fw={600}>全部暂停</Text>
                      <Text size="xs" c="dimmed">不接新单，也不再启动或续接新会话</Text>
                    </Menu.Item>
                  </Menu.Dropdown>
                </Menu>
              ) : (
                <>
                  <Button
                    size="xs"
                    variant="subtle"
                    color="gray"
                    disabled={busy}
                    onClick={() => void save(
                      { ...saved, pause: saved.pause === "drain" ? "all" : "drain" },
                      saved.pause === "drain" ? "流程已全部暂停" : "流程已暂停（不接新单），进行中的单会继续完成",
                    )}
                  >
                    {saved.pause === "drain" ? "切换为全部暂停" : "切换为不接新单"}
                  </Button>
                  <Button size="xs" variant="default" disabled={busy} onClick={() => void save({ ...saved, pause: "off" }, "流程已恢复")}>
                    恢复流程
                  </Button>
                </>
              )}
              <Button size="xs" disabled={!changed || !checked.success} loading={busy} onClick={() => { if (checked.success) void save(checked.data, "已保存"); }}>保存</Button>
            </Row>
          </Row>
        </header>

        {conflict ? (
          <Alert color="yellow" radius="md" mx={28} mt={16} title="别人刚改过这份设置，你的没有保存">
            <Row justify="space-between" align="center">
              <Text size="xs">重新加载会丢掉你这次的修改。</Text>
              <Button size="xs" variant="default" onClick={reloadTeam}>重新加载</Button>
            </Row>
          </Alert>
        ) : null}
        {models.error ? <Alert color="yellow" radius="md" mx={28} mt={16}>{`读不到本机的模型，暂时不能换模型：${models.error}`}</Alert> : null}

        <Tabs
          orientation="vertical"
          variant="unstyled"
          defaultValue={project.mode === "on" ? "开发" : "本机"}
          flex={1}
          mih={0}
          styles={{ list: { display: "flex", flexDirection: "column" }, tabLabel: { textAlign: "left" } }}
        >
          <Tabs.List className="flow-tabs-list">
            {step("开发", agentText(dev), ["dev", "inactiveDevs", "trunk", "retries", "asks"])}
            {step("CI 和冲突", draft.requireCi ? "必须通过" : "不要求", ["ci", "fixAttempts"])}
            {step("审核", review.note, ["reviewEnabled", "reviewers"])}
            {step("修改", rework.enabled ? `最多 ${rework.rows.length} 次` : "关闭", ["rework"])}
            {step("收尾", "手动合并")}
            {step("Bug 分诊", draft.triage.mode === "off" ? "关闭" : draft.triage.mode === "suggest" ? "仅建议" : `自动 · ${draft.triage.dailyLimit}/天`, ["triage"])}
            {step("定时任务", draft.jobs.length ? `${draft.jobs.filter((j) => j.enabled).length}/${draft.jobs.length}` : "无", ["jobs"])}
            {step("本机", MODES.find((m) => m.value === project.mode)!.label)}
          </Tabs.List>

          <ScrollArea flex={1} scrollbarSize={7}>
            <div style={{ maxWidth: 740, width: "100%", margin: "0 auto", padding: "24px 28px 40px" }}>
              <Tabs.Panel value="开发">
                <Stack gap={16}>
                  <Text size="sm" c="dimmed">启用另一位开发者会自动停用当前开发者。保存后只影响新认领的单子，进行中的单子沿用原配置。</Text>
                  {[dev, ...inactiveDevs].map((d, i) => {
                    const path = i === 0 ? "dev" : `inactiveDevs.${i - 1}`;
                    const name = i === 0 ? "开发" : `备选开发者 ${i}`;
                    const update = (next: Team["dev"]) => set(i === 0 ? { dev: next } : { inactiveDevs: replace(inactiveDevs, i - 1, next) });
                    return (
                      <Panel key={path} title={i === 0 ? "当前开发者" : name}
                        action={i === 0 ? <Badge color="teal" variant="light">已启用</Badge> : (
                          <Row gap={8}>
                            <Button size="xs" variant="light" aria-label={`启用${name}`}
                              onClick={() => set({ dev: d, inactiveDevs: replace(inactiveDevs, i - 1, dev) })}>启用</Button>
                            <ActionIcon size="sm" color="gray" variant="subtle" aria-label={`删除${name}`}
                              onClick={() => set({ inactiveDevs: inactiveDevs.filter((_, k) => k !== i - 1) })}>
                              <IconTrash size={15} />
                            </ActionIcon>
                          </Row>
                        )}>
                        <Setting label="模型" error={errors.get(`${path}.model`)}><AgentPicker name={name} value={agentOf(d)} onChange={(a) => update(withAgent(d, a))} /></Setting>
                        <Setting label="超时" hint="这么久没有动静就停掉" error={errors.get(`${path}.timeoutMinutes`)}><Count label={i === 0 ? "超时" : `${name}超时`} unit="分钟" value={d.timeoutMinutes} onChange={(timeoutMinutes) => update({ ...d, timeoutMinutes })} /></Setting>
                        <Prompt step="dev" value={d.prompt} error={errors.get(`${path}.prompt`)} onChange={(prompt) => update(withPrompt(d, prompt))} />
                      </Panel>
                    );
                  })}
                  <Button variant="default" leftSection={<IconPlus size={14} />} onClick={() => set({ inactiveDevs: [...inactiveDevs, { ...dev }] })}>添加开发者</Button>
                  <Panel title="分支与容错">
                    <Setting label="基准分支" hint="从它开始开发，PR 最后也合入它" error={errors.get("trunk")}><TextInput aria-label="基准分支" size="sm" w={180} value={draft.trunk} onChange={(e) => set({ trunk: e.currentTarget.value })} /></Setting>
                    <Setting label="无结果追问" hint="会话结束但没按格式给出结果时，在原会话里最多追问几次" error={errors.get("asks")}><Count label="无结果追问" unit="次" value={draft.asks} onChange={(asks) => set({ asks })} /></Setting>
                    <Setting label="失败重试" hint="会话崩溃或追问后仍没有结果时，新开会话再试几次" error={errors.get("retries")}><Count label="失败重试" unit="次" value={draft.retries} onChange={(retries) => set({ retries })} /></Setting>
                  </Panel>
                </Stack>
              </Tabs.Panel>

              <Tabs.Panel value="CI 和冲突">
                <Stack gap={16}>
                  <Panel title="CI 检查">
                    <Setting label="CI 必须通过"><Switch aria-label="CI 必须通过" checked={draft.requireCi} onChange={(e) => set({ requireCi: e.currentTarget.checked })} /></Setting>
                    {draft.requireCi ? <Setting label="等 CI 出现" hint="过了这么久还没有 CI 就停下找你" error={errors.get("ciGraceMinutes")}><Count label="等 CI 出现" unit="分钟" value={draft.ciGraceMinutes} onChange={(ciGraceMinutes) => set({ ciGraceMinutes })} /></Setting> : null}
                  </Panel>
                  <Panel title="冲突与重试上限">
                    <Setting label="自动解决冲突" hint="关掉后，有冲突就停下找你。需开启“自动修改”才生效"><Switch aria-label="自动解决冲突" checked={draft.fixConflicts} onChange={(e) => set({ fixConflicts: e.currentTarget.checked })} /></Setting>
                    {rework.enabled ? <Setting label="连续没修好就停" hint="CI 失败和冲突合在一起数，进了审核或你评论过就重新数" error={errors.get("fixAttempts")}><Count label="连续没修好就停" unit="次" value={draft.fixAttempts} onChange={(fixAttempts) => set({ fixAttempts })} /></Setting> : null}
                  </Panel>
                </Stack>
              </Tabs.Panel>

              <Tabs.Panel value="审核">
                <Stack gap={16}>
                  {errors.get("reviewers") ? <Alert color="red" radius="md">{errors.get("reviewers")}</Alert> : null}
                  <Panel
                    title="审核策略"
                    hint="只有未暂停的审核者参与审核。关闭自动审核会保留每位审核者的暂停状态和配置。"
                  >
                    <Setting label="自动审核" sub={review.sub}>
                      <Switch aria-label="自动审核" checked={draft.reviewEnabled} onChange={(e) => set({ reviewEnabled: e.currentTarget.checked })} />
                    </Setting>
                    <Setting label="再审范围" sub="首次审核始终检查整个 PR。增量审核只核对上次阻塞项和此后的改动及回归。">
                      <Select aria-label="再审范围" w={150} allowDeselect={false} value={draft.reviewScope}
                        data={[{ value: "incremental", label: "增量审核" }, { value: "full", label: "全量审核" }]}
                        onChange={(v) => { if (v === "incremental" || v === "full") set({ reviewScope: v }); }} />
                    </Setting>
                    {reviewers.length > 1 ? (
                      <Setting label="同时审核" hint="关掉就一个审完再审下一个。参与审核的人都通过才算过">
                        <Switch aria-label="同时审核" checked={draft.reviewInParallel} onChange={(e) => set({ reviewInParallel: e.currentTarget.checked })} />
                      </Setting>
                    ) : null}
                  </Panel>
                  {reviewers.map((r, i) => (
                    <Panel
                      key={i}
                      title={`审核者 ${i + 1}`}
                      hint="改名后按新的审核者算"
                      action={
                        <Row gap={8} wrap="nowrap">
                          {r.paused ? <Text size="xs" c="dimmed">已暂停</Text> : null}
                          <Button
                            variant={r.paused ? "light" : "default"}
                            size="xs"
                            leftSection={r.paused ? <IconPlayerPlay size={14} /> : <IconPlayerPause size={14} />}
                            aria-label={`${r.paused ? "恢复" : "暂停"}审核者 ${i + 1}`}
                            onClick={() => setReviewer(i, { ...r, paused: !r.paused })}
                          >
                            {r.paused ? "恢复" : "暂停"}
                          </Button>
                          <Tooltip label="删除审核者">
                            <ActionIcon variant="subtle" color="gray" size="sm" aria-label={`删除审核者 ${i + 1}`} onClick={() => set({ reviewers: reviewers.filter((_, k) => k !== i) })}>
                              <IconTrash size={15} />
                            </ActionIcon>
                          </Tooltip>
                        </Row>
                      }
                    >
                      <Setting label="标识名" error={errors.get(`reviewers.${i}.id`)}>
                        <TextInput aria-label={`审核者 ${i + 1} 的名字`} size="sm" w={200} value={r.id} onChange={(e) => setReviewer(i, { ...r, id: e.currentTarget.value })} />
                      </Setting>
                      <Setting label="模型" error={errors.get(`reviewers.${i}.model`)}><AgentPicker name={`审核者 ${i + 1}`} value={agentOf(r)} onChange={(a) => setReviewer(i, withAgent(r, a))} /></Setting>
                      <Setting label="备用模型" hint="主模型额度用完或重试后仍无法正常执行时自动切换" error={errors.get(`reviewers.${i}.fallback.model`)}>
                        {r.fallback ? (
                          <Row gap={6} wrap="nowrap">
                            <AgentPicker name={`审核者 ${i + 1} 备用`} value={agentOf(r.fallback)} onChange={(a) => setReviewer(i, withFallback(r, withAgent(r.fallback!, a)))} />
                            <Tooltip label="移除备用模型">
                              <ActionIcon variant="subtle" color="gray" size={30} aria-label={`移除审核者 ${i + 1} 的备用模型`} onClick={() => setReviewer(i, withFallback(r, undefined))}>
                                <IconX size={14} />
                              </ActionIcon>
                            </Tooltip>
                          </Row>
                        ) : (
                          <Button variant="default" size="xs" leftSection={<IconPlus size={13} />} onClick={() => setReviewer(i, withFallback(r, agentOf(dev)))}>
                            设置备用模型
                          </Button>
                        )}
                      </Setting>
                      {r.fallback ? (
                        <Prompt
                          step="review"
                          label="备用提示词"
                          hint="不单独设置时复用主审核者的提示词，适合主备属于不同提供方的场景"
                          defaultValue={r.prompt ?? DEFAULT_PROMPTS.review}
                          defaultText="复用主审核者"
                          customText="已独立设置"
                          resetText="复用主审核者"
                          value={r.fallback.prompt}
                          error={errors.get(`reviewers.${i}.fallback.prompt`)}
                          onChange={(prompt) => setReviewer(i, withFallback(r, withPrompt(r.fallback!, prompt)))}
                        />
                      ) : null}
                      <Setting label="超时" error={errors.get(`reviewers.${i}.timeoutMinutes`)}><Count label={`审核者 ${i + 1} 的超时`} unit="分钟" value={r.timeoutMinutes} onChange={(timeoutMinutes) => setReviewer(i, { ...r, timeoutMinutes })} /></Setting>
                      <Prompt step="review" value={r.prompt} error={errors.get(`reviewers.${i}.prompt`)} onChange={(prompt) => setReviewer(i, withPrompt(r, prompt))} />
                    </Panel>
                  ))}
                  {reviewers.length ? null : (
                    <Panel padded>
                      <Text size="xs" c="dimmed">
                        {draft.reviewEnabled ? "当前无审核者，CI 通过即视为完成。" : "当前无审核者，可提前添加配置，开启自动审核后生效。"}
                      </Text>
                    </Panel>
                  )}
                  <div>
                    <Button variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={addReviewer}>添加审核者</Button>
                  </div>
                </Stack>
              </Tabs.Panel>

              <Tabs.Panel value="修改">
                <Stack gap={16}>
                  <Panel
                    title="返工策略"
                    hint="关掉自动修改后，审核不过、CI 失败或有冲突都会直接停下找你"
                    action={rework.enabled ? <Button variant="light" size="xs" leftSection={<IconPlus size={14} />} onClick={() => setRework({ rows: [...rework.rows, { session: "original" }] })}>再加一次</Button> : null}
                  >
                    <Setting label="自动修改"><Switch aria-label="自动修改" checked={rework.enabled} onChange={(e) => setRework({ enabled: e.currentTarget.checked })} /></Setting>
                    {rework.enabled ? (
                      <div style={{ padding: "8px 0 12px" }}>
                        <Table verticalSpacing="xs">
                          <Table.Thead>
                            <Table.Tr>
                              <Table.Th>轮次</Table.Th>
                              <Table.Th>会话</Table.Th>
                              <Table.Th>模型</Table.Th>
                              <Table.Th />
                            </Table.Tr>
                          </Table.Thead>
                          <Table.Tbody>
                            {rework.rows.map((r, i) => (
                              <Table.Tr key={i}>
                                <Table.Td><Text size="xs" fw={500}>{`第 ${i + 1} 次`}</Text></Table.Td>
                                <Table.Td>
                                  <Select
                                    aria-label={`第 ${i + 1} 次谁来改`}
                                    size="xs"
                                    w={104}
                                    data={[{ value: "original", label: "原会话" }, { value: "new", label: "新会话" }]}
                                    value={r.session}
                                    allowDeselect={false}
                                    onChange={(v) => { if (v !== r.session) setRework({ rows: replace(rework.rows, i, v === "new" ? { session: "new", agent: agentOf(dev) } : { session: "original" }) }); }}
                                  />
                                </Table.Td>
                                <Table.Td>{r.session === "new" ? <AgentPicker name={`第 ${i + 1} 次`} allowDev value={r.agent} onChange={(agent) => setRework({ rows: replace(rework.rows, i, { session: "new", agent }) })} /> : <Text size="xs" c="dimmed">沿用原模型</Text>}</Table.Td>
                                <Table.Td>
                                  <Tooltip label="删除该轮">
                                    <ActionIcon variant="subtle" color="gray" size="sm" disabled={rework.rows.length === 1} aria-label={`删除第 ${i + 1} 次`} onClick={() => setRework({ rows: rework.rows.filter((_, k) => k !== i) })}>
                                      <IconTrash size={15} />
                                    </ActionIcon>
                                  </Tooltip>
                                </Table.Td>
                              </Table.Tr>
                            ))}
                          </Table.Tbody>
                        </Table>
                      </div>
                    ) : null}
                  </Panel>
                  {rework.enabled ? (
                    <Panel title="执行配置">
                      <Setting label="超时" hint="这么久没有动静就停掉" error={errors.get("rework.timeoutMinutes")}><Count label="修改的超时" unit="分钟" value={rework.timeoutMinutes} onChange={(timeoutMinutes) => setRework({ timeoutMinutes })} /></Setting>
                      <Prompt step="rework" value={rework.prompt} error={errors.get("rework.prompt")} onChange={(prompt) => set({ rework: withPrompt(rework, prompt) })} />
                    </Panel>
                  ) : null}
                </Stack>
              </Tabs.Panel>

              <Tabs.Panel value="收尾">
                <Panel title="合并后清理" hint="Foreman 不会自动合并 PR，合并或关闭后按以下规则清理。">
                  <Setting label="归档工作树" hint="PR 合并或关闭后归档；有未推送代码时不归档"><Switch aria-label="归档工作树" checked={draft.archive} onChange={(e) => set({ archive: e.currentTarget.checked })} /></Setting>
                </Panel>
              </Tabs.Panel>

              <Tabs.Panel value="Bug 分诊">
                <TriageSettings triage={draft.triage} fallbackAgent={dev} errors={errors} onChange={(triage) => set({ triage })} />
              </Tabs.Panel>

              <Tabs.Panel value="定时任务">
                <JobSettings jobs={draft.jobs} agent={dev} trunk={draft.trunk} hasIssue={project.issue !== undefined} errors={errors} onChange={(jobs) => set({ jobs })} />
              </Tabs.Panel>

              <Tabs.Panel value="本机">
                <Machine {...props} locked={changed} />
              </Tabs.Panel>
            </div>
          </ScrollArea>
        </Tabs>
      </main>
    </Models>
  );
}
