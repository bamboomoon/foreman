import { ActionIcon, Alert, Button, Center, Collapse, Group as Row, Menu, Modal, ScrollArea, Select, Stack, Stepper, Text, Textarea, Timeline, Title, UnstyledButton } from "@mantine/core";
import { IconAlertTriangle, IconBrandGithub, IconCheck, IconChevronRight, IconCode, IconDots, IconExternalLink, IconFlag, IconGitMerge, IconInfoCircle, IconLoader2, IconMessageQuestion, IconPlayerPlay, IconRotateClockwise, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { STAGES, type Card, type Command, type TicketEvent } from "../../shared/board.ts";
import { whenText } from "../../shared/format.ts";
import { api, openSession, openUrl, useAction } from "./api.ts";
import { ACTIONS } from "./model.ts";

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
  const { busy, run } = useAction();
  if (!card) return <main className="page"><div className="drag" /><Center flex={1}><Text c="dimmed">选一张单子看详情</Text></Center></main>;
  const { repo, ref, column, stages, events, pr, machine, hints, plan, writers } = card;
  const at = stages.findIndex((s) => s.state !== "done");
  const send = (command: Command) => run(async () => { await api.command(repo, ref, command); await reload(); }, "已经执行");
  // 待处理时，“继续”在答复框里
  const menu = card.commands.filter((c) => c !== "continue" || column === "done");
  const session = (events.find((e) => e.kind === "running") ?? events.find((e) => e.session))?.session;
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <Row px={32} justify="space-between" wrap="nowrap" align="flex-start">
        <div className="text">
          <Text size="sm" c="dimmed">{[`${repo} #${card.number}`, ...(pr ? [`PR #${pr.number}`] : []), ...(machine ? [machine.mine ? "本机" : machine.name] : [])].join(" · ")}</Text>
          <Title order={2} fz={22} lh={1.35}>{card.title}</Title>
        </div>
        <Row gap={6} wrap="nowrap">
          {session ? <Button variant="default" size="xs" leftSection={<IconExternalLink size={15} />} onClick={() => openSession(session)}>打开会话</Button> : null}
          <ActionIcon variant="default" size={30} aria-label="在 GitHub 查看" onClick={() => openUrl(pr?.url ?? card.url)}><IconBrandGithub size={16} /></ActionIcon>
          {menu.length ? (
            <Menu position="bottom-end" withinPortal>
              <Menu.Target><ActionIcon variant="default" size={30} aria-label="更多操作" loading={busy}><IconDots size={16} /></ActionIcon></Menu.Target>
              <Menu.Dropdown>{menu.map((c) => <Menu.Item key={c} color={ACTIONS[c].danger ? "red" : undefined} onClick={() => (ACTIONS[c].confirm ? setAsking(c) : void send(c))}>{ACTIONS[c].label}</Menu.Item>)}</Menu.Dropdown>
            </Menu>
          ) : null}
        </Row>
      </Row>

      <ScrollArea flex={1} scrollbarSize={8} mt={20}>
        <Stack gap={24} px={32} pb={32} maw={860}>
          {plan ? <Alert color="blue" icon={<IconInfoCircle />} title="只读试跑">{`启用后会：${plan}`}</Alert> : null}
          {column === "queued" ? (
            <Alert color="gray" title={card.step}>{card.step.startsWith("等名额") ? `${total === undefined ? "" : `本机同时最多做 ${total} 张单，`}有空名额就会自动开始。` : card.step.startsWith("等") ? "做完后自动开始，新分支会包含它的提交。" : "在 Issue 里改好后会自动继续。"}</Alert>
          ) : (
            <Stepper active={at < 0 ? stages.length : at} size="xs" iconSize={26} color="teal" completedIcon={<IconCheck size={15} />}>
              {stages.map((s, i) => (
                <Stepper.Step
                  key={i} label={STAGES[i]} description={s.note || undefined} allowStepSelect={false}
                  {...(s.state === "stopped" && { color: "yellow", icon: <IconAlertTriangle size={15} /> })}
                  {...(s.state === "now" && i < 3 && { color: "indigo", loading: true })}
                />
              ))}
            </Stepper>
          )}
          {column === "attention" ? <Answer card={card} reload={reload} /> : null}
          {column === "done" ? (
            <Alert color={hints.length ? "yellow" : "teal"} icon={<IconGitMerge />} title={hints.length ? hints.join("，") : "现在就能合并"}>
              <Row justify="space-between"><Text size="sm">Foreman 不会替你合并。</Text>{pr ? <Button size="xs" color="teal" variant={hints.length ? "light" : "filled"} onClick={() => openUrl(pr.url)}>{hints.length ? "查看 PR" : "去合并"}</Button> : null}</Row>
            </Alert>
          ) : hints.length ? <Alert color="yellow" icon={<IconAlertTriangle />}>{hints.join("，")}</Alert> : null}
          {writers.length ? (
            <Select
              label="接着改会回到哪个会话" description="改选后又有人用过别的会话，就跟着最近用的走" allowDeselect={false} disabled={busy} maw={420}
              data={writers.map((w) => ({ value: w.id, label: `${w.title}（${w.model}）` }))} value={writers.find((w) => w.current)?.id ?? null}
              onChange={(id) => { if (id) void run(async () => { await api.choose(repo, ref, id); await reload(); }); }}
            />
          ) : null}
          {events.length ? (
            <div>
              <Text fw={600} mb={14}>过程</Text>
              <Timeline active={events.length} bulletSize={24} lineWidth={1.5}>
                {events.map((e, i) => {
                  const { icon: Icon, color } = LOOK[e.kind];
                  return <Timeline.Item key={`${events.length - i}`} color={color} bullet={<Icon size={13} />} title={<EventTitle event={e} />}><EventBody event={e} tool={tool} /></Timeline.Item>;
                })}
              </Timeline>
            </div>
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
    </main>
  );
}

function Answer({ card: { repo, ref, step, todo, report, pr, commands, plan, machine }, reload }: { card: Card; reload(): Promise<void> }) {
  const [text, setText] = useState("");
  const { busy, run } = useAction();
  const can = commands.includes("continue");
  const send = () => { if (text.trim()) void run(async () => { await api.answer(repo, ref, text); setText(""); await reload(); }, "已答复，单子继续"); };
  return (
    <section className="ask" aria-label="需要你决定">
      <Text fw={600} c="var(--warn)" size="sm">{step}</Text>
      {report ? <Text className="text report" mt={6} mb={12}>{report}</Text> : <Text className="text" mt={4} mb={12}>{[todo, ...(machine && !machine.mine ? [`完整说明在 ${pr ? "PR" : "Issue"} 的评论里`] : [])].filter(Boolean).join("。")}</Text>}
      {can ? (
        <>
          <Textarea
            aria-label="你的答复" placeholder={todo ?? "写下你的决定"} autosize minRows={2} maxRows={8} value={text} onChange={(e) => setText(e.currentTarget.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) send(); }}
          />
          <Row justify="space-between" mt={10}>
            <Text size="xs" c="dimmed">{`会用你的 GitHub 账号评论到 ${pr ? "PR" : "Issue"} 上`}</Text>
            <Row gap={8}>
              <Button size="xs" variant="subtle" color="gray" disabled={busy} onClick={() => void run(async () => { await api.command(repo, ref, "continue"); await reload(); }, "单子继续")}>不答复，直接继续</Button>
              <Button size="xs" disabled={!text.trim()} loading={busy} onClick={send}>答复并继续</Button>
            </Row>
          </Row>
        </>
      ) : plan === undefined && commands.length ? <Text size="sm" c="dimmed">已经让它继续了，等下一轮开始。</Text> : <Text size="sm" c="dimmed">只读试跑时不能操作。</Text>}
    </section>
  );
}

const EventTitle = ({ event: { title, at } }: { event: TicketEvent }) => (
  <Row justify="space-between" wrap="nowrap"><Text size="sm" fw={600}>{title}</Text>{at === undefined ? null : <Text size="xs" c="dimmed">{whenText(at, Date.now())}</Text>}</Row>
);

function EventBody({ event: { text, report, session }, tool }: { event: TicketEvent; tool: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Text size="sm" c="dimmed" className="text">{text}</Text>
      <Row gap={14} mt={2}>
        {report ? (
          <UnstyledButton aria-expanded={open} onClick={() => setOpen(!open)}>
            <Row gap={2}><IconChevronRight size={14} style={{ transform: open ? "rotate(90deg)" : undefined }} /><Text size="xs">{open ? "收起" : "看完整回复"}</Text></Row>
          </UnstyledButton>
        ) : null}
        {session ? <UnstyledButton onClick={() => openSession(session)}><Text size="xs">{`在 ${tool} 中打开`}</Text></UnstyledButton> : null}
      </Row>
      {report ? <Collapse expanded={open}><Text size="sm" className="text report" mt={6} p={12} style={{ background: "var(--list)", borderRadius: 8 }}>{report}</Text></Collapse> : null}
    </>
  );
}
