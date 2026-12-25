import { ActionIcon, Alert, Button, Center, Collapse, Group as Row, Menu, Modal, ScrollArea, Stack, Stepper, Text, Textarea, Timeline, Title, UnstyledButton } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconAlertTriangle, IconBrandGithub, IconCheck, IconChevronRight, IconCode, IconDots, IconExternalLink, IconFlag, IconGitMerge, IconMessageQuestion, IconPlayerPlay, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { ACTIONS, STEPS, type Action, type Event, type EventKind, type Ticket } from "./model.ts";

const LOOK: Record<EventKind, { icon: typeof IconCheck; color: string }> = {
  claim: { icon: IconPlayerPlay, color: "gray" },
  dev: { icon: IconCode, color: "gray" },
  ci: { icon: IconCheck, color: "teal" },
  pass: { icon: IconCheck, color: "teal" },
  reject: { icon: IconX, color: "red" },
  ask: { icon: IconMessageQuestion, color: "yellow" },
  done: { icon: IconFlag, color: "teal" },
};
const demo = (message: string) => notifications.show({ message: `${message}（示例，没有真的执行）` });

export function TicketDetail({ ticket }: { ticket: Ticket | undefined }) {
  const [asking, setAsking] = useState<Action>();
  if (!ticket) return <main className="page"><Center h="100%"><Text c="dimmed">选一张单子看详情</Text></Center></main>;
  const { steps, ask, mergeAfter, events, actions, pr } = ticket;
  const at = steps.findIndex((s) => s.state !== "done");
  const run = (action: Action) => (ACTIONS[action].confirm ? setAsking(action) : demo(ACTIONS[action].label));
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <Row px={32} justify="space-between" wrap="nowrap" align="flex-start">
        <div className="text">
          <Text size="sm" c="dimmed">{[`${ticket.repo} #${ticket.number}`, ...(pr ? [`PR #${pr}`] : []), ...(ticket.machine ? [ticket.machine] : [])].join(" · ")}</Text>
          <Title order={2} fz={22} lh={1.35}>{ticket.title}</Title>
        </div>
        <Row gap={6} wrap="nowrap">
          {events.length ? <Button variant="default" size="xs" leftSection={<IconExternalLink size={15} />} onClick={() => demo("在 Alma 中打开")}>打开会话</Button> : null}
          <ActionIcon variant="default" size={30} aria-label="在 GitHub 查看" onClick={() => demo("在 GitHub 查看")}><IconBrandGithub size={16} /></ActionIcon>
          <Menu position="bottom-end" withinPortal>
            <Menu.Target><ActionIcon variant="default" size={30} aria-label="更多操作"><IconDots size={16} /></ActionIcon></Menu.Target>
            <Menu.Dropdown>{actions.map((a) => <Menu.Item key={a} color={a === "close" || a === "stop" ? "red" : undefined} onClick={() => run(a)}>{ACTIONS[a].label}</Menu.Item>)}</Menu.Dropdown>
          </Menu>
        </Row>
      </Row>

      <ScrollArea flex={1} scrollbarSize={8} mt={20}>
        <Stack gap={24} px={32} pb={32} maw={860}>
          {ticket.group === "queued" ? (
            <Alert color="gray" title={ticket.status}>{ticket.status === "等名额" ? "本机同时最多做 2 张单，有空名额就会自动开始。" : "前置的单做完后自动开始，新分支会包含它的提交。"}</Alert>
          ) : (
            <Stepper active={at < 0 ? steps.length : at} size="xs" iconSize={26} color="teal" completedIcon={<IconCheck size={15} />}>
              {steps.map((s, i) => (
                <Stepper.Step
                  key={i} label={STEPS[i]} description={s.note || undefined} allowStepSelect={false}
                  {...(s.state === "stopped" && { color: "yellow", icon: <IconAlertTriangle size={15} /> })}
                  {...(s.state === "now" && i < 3 && { color: "indigo", loading: true })}
                />
              ))}
            </Stepper>
          )}
          {ask ? <Answer ask={ask} onPr={pr !== undefined} /> : null}
          {ticket.group === "done" ? (
            <Alert color="teal" icon={<IconGitMerge />} title={mergeAfter ? `先合并 #${mergeAfter}，再合并这个` : "现在就能合并"}>
              <Row justify="space-between"><Text size="sm">Foreman 不会替你合并。</Text><Button size="xs" color="teal" variant={mergeAfter ? "light" : "filled"} onClick={() => demo("打开 PR")}>{mergeAfter ? "查看 PR" : "去合并"}</Button></Row>
            </Alert>
          ) : null}
          {events.length ? (
            <div>
              <Text fw={600} mb={14}>过程</Text>
              <Timeline active={events.length} bulletSize={24} lineWidth={1.5}>
                {events.map((e, i) => {
                  const { icon: Icon, color } = LOOK[e.kind];
                  return <Timeline.Item key={i} color={color} bullet={<Icon size={13} />} title={<EventTitle event={e} />}><EventBody event={e} /></Timeline.Item>;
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
          <Button color={asking === "close" || asking === "stop" ? "red" : "indigo"} onClick={() => { if (asking) demo(ACTIONS[asking].label); setAsking(undefined); }}>{asking ? ACTIONS[asking].label : ""}</Button>
        </Row>
      </Modal>
    </main>
  );
}

function Answer({ ask, onPr }: { ask: string; onPr: boolean }) {
  const [text, setText] = useState("");
  const send = () => { if (text.trim()) demo("已答复，单子继续"); };
  return (
    <section className="ask" aria-label="需要你决定">
      <Text fw={600} c="var(--warn)" size="sm">需要你决定</Text>
      <Text className="text" mt={4} mb={12}>{ask}</Text>
      <Textarea
        aria-label="你的答复" placeholder="写下你的决定" autosize minRows={2} maxRows={8} value={text} onChange={(e) => setText(e.currentTarget.value)}
        onKeyDown={(e) => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) send(); }}
      />
      <Row justify="space-between" mt={10}>
        <Text size="xs" c="dimmed">{`会用你的 GitHub 账号评论到${onPr ? " PR" : " Issue"} 上`}</Text>
        <Row gap={8}>
          <Button size="xs" variant="subtle" color="gray" onClick={() => demo("直接继续")}>不答复，直接继续</Button>
          <Button size="xs" disabled={!text.trim()} onClick={send}>答复并继续</Button>
        </Row>
      </Row>
    </section>
  );
}

const EventTitle = ({ event }: { event: Event }) => (
  <Row justify="space-between" wrap="nowrap"><Text size="sm" fw={600}>{event.title}</Text><Text size="xs" c="dimmed">{event.at}</Text></Row>
);

function EventBody({ event }: { event: Event }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Text size="sm" c="dimmed" className="text">{event.text}</Text>
      {event.report ? (
        <>
          <UnstyledButton aria-expanded={open} onClick={() => setOpen(!open)} mt={2}>
            <Row gap={2}><IconChevronRight size={14} style={{ transform: open ? "rotate(90deg)" : undefined }} /><Text size="xs">{open ? "收起" : "看完整回复"}</Text></Row>
          </UnstyledButton>
          <Collapse expanded={open}><Text size="sm" className="text" mt={6} p={12} style={{ background: "var(--list)", borderRadius: 8 }}>{event.report}</Text></Collapse>
        </>
      ) : null}
    </>
  );
}
