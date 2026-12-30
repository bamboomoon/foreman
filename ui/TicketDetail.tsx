import { ActionIcon, Alert, Badge, Button, Center, Collapse, Group as Row, Menu, Modal, ScrollArea, Select, Stack, Stepper, Text, Textarea, Timeline, Title, Tooltip, UnstyledButton } from "@mantine/core";
import { IconAlertTriangle, IconBrandGithub, IconCheck, IconChevronRight, IconCode, IconDots, IconExternalLink, IconFlag, IconGitMerge, IconInfoCircle, IconLoader2, IconMessageQuestion, IconPlayerPause, IconPlayerPlay, IconRotateClockwise, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { STAGES, type Card, type Command, type TicketEvent } from "../shared/board.ts";
import type { WorktreeItem } from "../shared/desktop.ts";
import { whenText } from "../shared/format.ts";
import { api, openSession, openUrl, useAction } from "./api.ts";
import { ACTIONS, bugBadgeOf } from "./model.ts";
import { InfoTip, Panel, Setting } from "./parts.tsx";
import { RemoveWorktreeModal } from "./Worktrees.tsx";

const LOOK: Record<TicketEvent["kind"], { icon: typeof IconCheck; color: string }> = {
  claim: { icon: IconPlayerPlay, color: "gray" },
  work: { icon: IconCode, color: "gray" },
  running: { icon: IconLoader2, color: "indigo" },
  pass: { icon: IconCheck, color: "teal" },
  reject: { icon: IconX, color: "red" },
  ask: { icon: IconMessageQuestion, color: "yellow" },
  broken: { icon: IconAlertTriangle, color: "red" },
  continue: { icon: IconRotateClockwise, color: "gray" },
  done: { icon: IconFlag, color: "teal" },
};

export function TicketDetail({ card, tool, total, reload }: { card: Card | undefined; tool: string; total: number | undefined; reload(): Promise<void> }) {
  const [asking, setAsking] = useState<Command>();
  const [removingWorktree, setRemovingWorktree] = useState<WorktreeItem>();
  const { busy, run } = useAction();
  if (!card) return <main className="page"><div className="drag" /><Center flex={1}><Text size="sm" c="dimmed">选择一张单子</Text></Center></main>;
  const { repo, ref, column, stages, events, pr, machine, hints, plan, writers, paused, quota, triage, bug, workspaceId } = card;
  const badge = bugBadgeOf(bug);
  const at = stages.findIndex((s) => s.state !== "done");
  const send = (command: Command) => run(async () => { await api.command(repo, ref, command); await reload(); }, "已经执行");
  const isTriageCard = triage?.state === "triaging" || triage?.state === "pending" || triage?.state === "skipped";
  const canPause = column === "working" && !isTriageCard && machine?.mine === true && plan === undefined;
  const togglePause = () => run(async () => { await api.setTaskPaused(repo, ref, !paused); await reload(); }, paused ? "单子已恢复" : "单子已暂停");
  const resumeQuota = (id: string) => run(async () => { await api.resumeQuota(repo, ref, id); await reload(); }, "已发送继续，会话续跑中");
  // 待处理时，“继续”在答复框里；分诊卡片的主操作也在正文区展示
  const menu = card.commands.filter((c) => (c !== "continue" || column === "done") && !(isTriageCard && ["approve", "skip", "retriage"].includes(c)));
  const canManageWorktree = workspaceId !== undefined && plan === undefined;
  const requestRemoveWorktree = () =>
    void run(async () => {
      const all = await api.worktrees();
      const target = all.find((w) => w.id === workspaceId);
      if (!target) throw new Error("找不到这个工作区，可能已经被删除");
      if (target.running) throw new Error("该工作区正在运行中，不能删除；如需清理请先暂停或停手");
      if (target.uncommitted) throw new Error("该工作区有未提交改动，为避免丢失代码不能删除");
      setRemovingWorktree(target);
    });
  const confirmRemoveWorktree = (item: WorktreeItem) =>
    void run(async () => {
      await api.removeWorktree(item.id);
      setRemovingWorktree(undefined);
      await reload();
    }, `已删除工作区（已保留分支 ${item.branch}）`);
  const session = (events.find((e) => e.kind === "running") ?? events.find((e) => e.session))?.session;
  const queueHint = card.step.includes("等名额")
    ? `${total === undefined ? "" : `本机并发上限 ${total} 张，`}有空位会自动开始`
    : card.step.includes("等")
      ? "前置单完成后自动开始，新分支会包含其提交"
      : "在 Issue 里改好后会自动继续";

  return (
    <main className="page">
      <header className="page-header">
        <div className="drag" style={{ height: 10 }} />
        <Row justify="space-between" wrap="nowrap" align="center" gap={16}>
          <div className="text" style={{ minWidth: 0 }}>
            <Row gap={6} wrap="nowrap" mb={2}>
              {badge ? <Badge size="xs" variant="light" color={badge.color} tt="none" style={{ flex: "none" }}>{badge.label}</Badge> : null}
              <Text size="xs" c="dimmed" truncate>
                {[`${repo} #${card.number}`, ...(pr ? [`PR #${pr.number}`] : []), ...(machine ? [machine.mine ? "本机" : machine.name] : [])].join(" · ")}
              </Text>
            </Row>
            <Title order={2} fz={19} lh={1.3} lineClamp={1}>{card.title}</Title>
          </div>
          <Row gap={6} wrap="nowrap" style={{ flex: "none" }}>
            {canPause ? (
              paused ? (
                <Tooltip label="恢复这张单，继续往下推进">
                  <Button variant="light" color="indigo" size="xs" loading={busy} leftSection={<IconPlayerPlay size={14} />} onClick={() => void togglePause()}>
                    恢复
                  </Button>
                </Tooltip>
              ) : (
                <Tooltip label="暂停这张单，停掉它正在跑的会话">
                  <Button variant="default" size="xs" loading={busy} leftSection={<IconPlayerPause size={14} />} onClick={() => void togglePause()}>
                    暂停
                  </Button>
                </Tooltip>
              )
            ) : null}
            {session ? (
              <Tooltip label={`在 ${tool} 中打开会话`}>
                <Button variant="default" size="xs" leftSection={<IconExternalLink size={14} />} onClick={() => openSession(session)}>打开会话</Button>
              </Tooltip>
            ) : null}
            <Tooltip label={pr ? `在 GitHub 查看 PR #${pr.number}` : "在 GitHub 查看 Issue"}>
              <ActionIcon variant="default" size={30} aria-label="在 GitHub 查看" onClick={() => openUrl(pr?.url ?? card.url)}><IconBrandGithub size={16} /></ActionIcon>
            </Tooltip>
            {menu.length || canManageWorktree ? (
              <Menu position="bottom-end" withinPortal>
                <Menu.Target>
                  <Tooltip label="更多操作">
                    <ActionIcon variant="default" size={30} aria-label="更多操作" loading={busy}><IconDots size={16} /></ActionIcon>
                  </Tooltip>
                </Menu.Target>
                <Menu.Dropdown>
                  {menu.map((c) => (
                    <Menu.Item key={c} color={ACTIONS[c].danger ? "red" : undefined} onClick={() => (ACTIONS[c].confirm ? setAsking(c) : void send(c))}>
                      {ACTIONS[c].label}
                    </Menu.Item>
                  ))}
                  {canManageWorktree ? (
                    <Menu.Item color="red" disabled={column === "working" && !paused} onClick={requestRemoveWorktree}>
                      删除工作区（保留分支）
                    </Menu.Item>
                  ) : null}
                </Menu.Dropdown>
              </Menu>
            ) : null}
          </Row>
        </Row>
      </header>

      <ScrollArea flex={1} scrollbarSize={7}>
        <Stack gap={16} p="20px 28px 32px" maw={820} mx="auto" w="100%">
          {plan ? (
            <Alert color="blue" radius="md" icon={<IconInfoCircle size={17} />} title="只读试跑">
              {`启用后会：${plan}`}
            </Alert>
          ) : null}

          <Panel padded>
            {column === "queued" ? (
              <Row justify="space-between" wrap="nowrap">
                <Row gap={8}>
                  <Text size="sm" fw={600}>{card.step}</Text>
                  <InfoTip label={queueHint} />
                </Row>
                <Text size="xs" c="dimmed">{bug?.auto ? "自动分诊放行" : bug ? "Bug 单" : "任务单"}</Text>
              </Row>
            ) : isTriageCard ? (
              <Row justify="space-between" wrap="nowrap">
                <Text size="sm" fw={600}>{card.step}</Text>
                <Text size="xs" c="dimmed">
                  {triage.state === "triaging" ? "自动分诊中" : triage.state === "pending" ? "待你拍板" : "已跳过"}
                </Text>
              </Row>
            ) : (
              <Stepper active={at < 0 ? stages.length : at} size="xs" iconSize={24} color="teal" completedIcon={<IconCheck size={14} />}>
                {stages.map((s, i) => (
                  <Stepper.Step
                    key={i}
                    label={STAGES[i]}
                    description={s.note || undefined}
                    allowStepSelect={false}
                    {...(s.state === "stopped" && { color: "yellow", icon: <IconAlertTriangle size={14} /> })}
                    {...(s.state === "now" && i < 3 && (paused ? { color: "yellow", icon: <IconPlayerPause size={14} /> } : quota ? { color: "yellow", icon: <IconAlertTriangle size={14} /> } : { color: "indigo", loading: true }))}
                  />
                ))}
              </Stepper>
            )}
          </Panel>

          {column === "queued" && triage?.report ? (
            <Panel title="分诊说明" padded>
              <Text size="sm" className="text report">{triage.report}</Text>
            </Panel>
          ) : null}

          {triage?.state === "pending" || triage?.state === "skipped" ? (
            <TriageDecision card={card} busy={busy} onCommand={(c) => void send(c)} />
          ) : column === "attention" ? (
            <Answer card={card} reload={reload} />
          ) : null}

          {column === "done" ? (
            <Alert
              color={hints.length ? "yellow" : "teal"}
              radius="md"
              icon={<IconGitMerge size={17} />}
              title={hints.length ? hints.join("，") : "可以合并"}
            >
              <Row justify="space-between" align="center" mt={2}>
                <Row gap={6}>
                  <Text size="xs" c="dimmed">需手动合并</Text>
                  <InfoTip label="Foreman 不会自动合并 PR，请在 GitHub 确认并合并。" />
                </Row>
                {pr ? (
                  <Button size="xs" color="teal" variant={hints.length ? "light" : "filled"} onClick={() => openUrl(pr.url)}>
                    {hints.length ? "查看 PR" : "去合并"}
                  </Button>
                ) : null}
              </Row>
            </Alert>
          ) : hints.length ? (
            <Alert color="yellow" radius="md" icon={<IconAlertTriangle size={17} />}>{hints.join("，")}</Alert>
          ) : null}

          {writers.length ? (
            <Panel>
              <Setting label="后续修改会话" hint="改选后如果又有人用过别的会话，就跟着最近用的走">
                <Select
                  aria-label="接着改会回到哪个会话"
                  size="sm"
                  w={260}
                  allowDeselect={false}
                  disabled={busy}
                  data={writers.map((w) => ({ value: w.id, label: `${w.title}（${w.model}）` }))}
                  value={writers.find((w) => w.current)?.id ?? null}
                  onChange={(id) => { if (id) void run(async () => { await api.choose(repo, ref, id); await reload(); }); }}
                />
              </Setting>
            </Panel>
          ) : null}

          {events.length ? (
            <Panel title="过程" padded>
              <Timeline active={events.length} bulletSize={22} lineWidth={1.5}>
                {events.map((e, i) => {
                  const { icon: Icon, color } = LOOK[e.kind];
                  return (
                    <Timeline.Item key={`${events.length - i}`} color={color} bullet={<Icon size={12} />} title={<EventTitle event={e} />}>
                      <EventBody event={e} tool={tool} busy={busy} onResume={e.quotaResume && e.session ? () => void resumeQuota(e.session!) : undefined} />
                    </Timeline.Item>
                  );
                })}
              </Timeline>
            </Panel>
          ) : null}
        </Stack>
      </ScrollArea>

      <Modal opened={asking !== undefined} onClose={() => setAsking(undefined)} title={asking ? ACTIONS[asking].label : ""} centered size="sm">
        <Text size="sm">{asking ? ACTIONS[asking].confirm : ""}</Text>
        <Row justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setAsking(undefined)}>取消</Button>
          <Button color={asking && ACTIONS[asking].danger ? "red" : "indigo"} onClick={() => { if (asking) void send(asking); setAsking(undefined); }}>{asking ? ACTIONS[asking].label : ""}</Button>
        </Row>
      </Modal>
      <RemoveWorktreeModal item={removingWorktree} busy={busy} onClose={() => setRemovingWorktree(undefined)} onConfirm={confirmRemoveWorktree} />
    </main>
  );
}

function TriageDecision({ card: { step, report, commands, plan, triage }, busy, onCommand }: { card: Card; busy: boolean; onCommand(c: Command): void }) {
  const skipped = triage?.state === "skipped";
  return (
    <section className="ask" aria-label={skipped ? "已跳过不修" : "需要你决定"}>
      <Row gap={6} mb={6}>
        <Text fw={650} c={skipped ? "dimmed" : "var(--warn)"} size="sm">{step}</Text>
        <InfoTip label={skipped ? "判定为低性价比并已沉淀为拒修判例；随时可以入队修复或重新分诊。" : "入队修复会按人工排队优先级进入开发；跳过不修会保留 Issue 开放并沉淀为拒修判例。"} />
      </Row>
      {report ? (
        <Text size="sm" className="text report" mb={12}>{report}</Text>
      ) : (
        <Text size="sm" className="text" mb={12}>完整分诊说明见 GitHub Issue 评论。</Text>
      )}
      {plan === undefined && commands.length ? (
        <Row justify="flex-end" gap={8}>
          {commands.includes("retriage") ? (
            <Button size="xs" variant="subtle" color="gray" disabled={busy} onClick={() => onCommand("retriage")}>重新分诊</Button>
          ) : null}
          {commands.includes("skip") ? (
            <Button size="xs" variant="default" disabled={busy} onClick={() => onCommand("skip")}>跳过不修</Button>
          ) : null}
          {commands.includes("approve") ? (
            <Button size="xs" color="indigo" loading={busy} onClick={() => onCommand("approve")}>入队修复</Button>
          ) : null}
        </Row>
      ) : (
        <Text size="xs" c="dimmed">只读试跑不可操作</Text>
      )}
    </section>
  );
}

function Answer({ card: { repo, ref, step, todo, report, pr, commands, plan, machine }, reload }: { card: Card; reload(): Promise<void> }) {
  const [text, setText] = useState("");
  const { busy, run } = useAction();
  const can = commands.includes("continue");
  const send = () => { if (text.trim()) void run(async () => { await api.answer(repo, ref, text); setText(""); await reload(); }, "已答复，单子继续"); };
  return (
    <section className="ask" aria-label="需要你决定">
      <Row gap={6} mb={6}>
        <Text fw={650} c="var(--warn)" size="sm">{step}</Text>
        {can ? <InfoTip label={`答复会用你的 GitHub 账号评论到 ${pr ? "PR" : "Issue"} 上（⌘/Ctrl + Enter 提交）`} /> : null}
      </Row>
      {report ? (
        <Text size="sm" className="text report" mb={12}>{report}</Text>
      ) : (
        <Text size="sm" className="text" mb={12}>
          {[todo, ...(machine && !machine.mine ? [`完整说明见 ${pr ? "PR" : "Issue"} 评论`] : [])].filter(Boolean).join("。")}
        </Text>
      )}
      {can ? (
        <>
          <Textarea
            aria-label="你的答复"
            placeholder={todo ?? "写下你的决定…"}
            autosize
            minRows={2}
            maxRows={8}
            value={text}
            onChange={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) send(); }}
          />
          <Row justify="flex-end" gap={8} mt={10}>
            <Tooltip label="不发评论，直接让流程继续">
              <Button size="xs" variant="subtle" color="gray" disabled={busy} onClick={() => void run(async () => { await api.command(repo, ref, "continue"); await reload(); }, "单子继续")}>
                直接继续
              </Button>
            </Tooltip>
            <Button size="xs" disabled={!text.trim()} loading={busy} onClick={send}>答复并继续</Button>
          </Row>
        </>
      ) : plan === undefined && commands.length ? (
        <Text size="xs" c="dimmed">已继续，等待下一轮开始</Text>
      ) : (
        <Text size="xs" c="dimmed">只读试跑不可操作</Text>
      )}
    </section>
  );
}

const EventTitle = ({ event: { title, at } }: { event: TicketEvent }) => (
  <Row justify="space-between" wrap="nowrap">
    <Text size="sm" fw={600}>{title}</Text>
    {at === undefined ? null : <Text size="xs" c="dimmed">{whenText(at, Date.now())}</Text>}
  </Row>
);

function EventBody({ event: { text, report, session, quotaResume }, tool, busy, onResume }: { event: TicketEvent; tool: string; busy: boolean; onResume?: (() => void) | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Text size="xs" c="dimmed" className="text" mt={2}>{text}</Text>
      {report || session || (quotaResume && onResume) ? (
        <Row gap={12} mt={6} align="center">
          {quotaResume && onResume ? (
            <Tooltip label="不等冷却缓冲，立即向这个会话发送“继续”">
              <Button variant="light" color="indigo" size="xs" loading={busy} leftSection={<IconPlayerPlay size={13} />} onClick={onResume}>
                续跑
              </Button>
            </Tooltip>
          ) : null}
          {report ? (
            <UnstyledButton aria-expanded={open} onClick={() => setOpen(!open)}>
              <Row gap={2}><IconChevronRight size={13} style={{ transform: open ? "rotate(90deg)" : undefined, transition: "transform 140ms ease" }} /><Text size="xs" c="dimmed">{open ? "收起" : "完整回复"}</Text></Row>
            </UnstyledButton>
          ) : null}
          {session ? <UnstyledButton onClick={() => openSession(session)}><Text size="xs" c="dimmed">{`在 ${tool} 中打开`}</Text></UnstyledButton> : null}
        </Row>
      ) : null}
      {report ? <Collapse expanded={open}><Text size="xs" className="text report code-block" mt={6}>{report}</Text></Collapse> : null}
    </>
  );
}
