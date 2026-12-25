import { Group as Row, Kbd, ScrollArea, Text, UnstyledButton } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import { GROUPS, type Group, type Ticket } from "./model.ts";

const MAC = navigator.platform.startsWith("Mac");

export function TicketList({ tickets, open, setOpen, search }: { tickets: Ticket[]; open: string | undefined; setOpen(id: string): void; search(): void }) {
  const groups = (Object.keys(GROUPS) as Group[]).map((group) => ({ group, own: tickets.filter((t) => t.group === group) })).filter((g) => g.own.length);
  return (
    <section className="list" aria-label="单子">
      <UnstyledButton onClick={search} m={12} px={10} py={7} style={{ border: "1px solid var(--line)", borderRadius: 8, background: "var(--page)" }}>
        <Row justify="space-between" wrap="nowrap">
          <Row gap={8}><IconSearch size={15} color="var(--muted)" /><Text size="sm" c="dimmed">搜索</Text></Row>
          <Kbd size="xs">{MAC ? "⌘ K" : "Ctrl K"}</Kbd>
        </Row>
      </UnstyledButton>
      <ScrollArea flex={1} scrollbarSize={6} px={8} pb={8}>
        {groups.length ? groups.map(({ group, own }) => (
          <div key={group}>
            <Text size="xs" fw={600} c="dimmed" px={12} pt={10} pb={4}>{GROUPS[group]}</Text>
            {own.map((t) => (
              <UnstyledButton key={t.id} className="row" data-active={t.id === open || undefined} aria-current={t.id === open || undefined} onClick={() => setOpen(t.id)}>
                <Text size="sm" fw={600} lineClamp={2}>{t.title}</Text>
                <Row justify="space-between" wrap="nowrap" gap={8} mt={3}>
                  <Text size="xs" c={group === "attention" ? "var(--warn)" : "dimmed"} truncate>{t.status}</Text>
                  {group === "working" ? <span className="steps" aria-hidden>{t.steps.map((s, i) => <span key={i} data-state={s.state} />)}</span> : null}
                </Row>
                <Text size="xs" c="dimmed" mt={2}>{`${t.repo} #${t.number} · ${t.time}`}</Text>
              </UnstyledButton>
            ))}
          </div>
        )) : <Text size="sm" c="dimmed" ta="center" py={48}>这里没有单子</Text>}
      </ScrollArea>
    </section>
  );
}
