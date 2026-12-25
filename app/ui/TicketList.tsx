import { Alert, Group as Row, Kbd, ScrollArea, Text, UnstyledButton } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import type { Card, Column } from "../../shared/board.ts";
import { GROUPS, idOf, shortName, statusOf, timeOf } from "./model.ts";

const MAC = navigator.platform.startsWith("Mac");

export function TicketList({ cards, readAt, warnings, open, setOpen, search }: { cards: Card[]; readAt: number; warnings: string[]; open: string | undefined; setOpen(id: string): void; search(): void }) {
  const groups = (Object.keys(GROUPS) as Column[]).map((group) => ({ group, own: cards.filter((c) => c.column === group) })).filter((g) => g.own.length);
  return (
    <section className="list" aria-label="单子">
      <UnstyledButton onClick={search} m={12} px={10} py={7} style={{ border: "1px solid var(--line)", borderRadius: 8, background: "var(--page)" }}>
        <Row justify="space-between" wrap="nowrap">
          <Row gap={8}><IconSearch size={15} color="var(--muted)" /><Text size="sm" c="dimmed">搜索</Text></Row>
          <Kbd size="xs">{MAC ? "⌘ K" : "Ctrl K"}</Kbd>
        </Row>
      </UnstyledButton>
      <ScrollArea flex={1} scrollbarSize={6} px={8} pb={8}>
        {warnings.map((text) => <Alert key={text} color="yellow" p={10} mb={8} className="text"><Text size="xs">{text}</Text></Alert>)}
        {groups.length ? groups.map(({ group, own }) => (
          <div key={group}>
            <Text size="xs" fw={600} c="dimmed" px={12} pt={10} pb={4}>{GROUPS[group]}</Text>
            {own.map((c) => {
              const active = idOf(c) === open || undefined;
              return (
                <UnstyledButton key={idOf(c)} className="row" data-active={active} aria-current={active} onClick={() => setOpen(idOf(c))}>
                  <Text size="sm" fw={600} lineClamp={2}>{c.title}</Text>
                  <Row justify="space-between" wrap="nowrap" gap={8} mt={3}>
                    <Text size="xs" c={group === "attention" ? "var(--warn)" : "dimmed"} truncate>{statusOf(c)}</Text>
                    {group === "working" ? <span className="steps" aria-hidden>{c.stages.map((s, i) => <span key={i} data-state={s.state} />)}</span> : null}
                  </Row>
                  <Text size="xs" c="dimmed" mt={2} truncate>{`${shortName(c.repo)} #${c.number} · ${timeOf(c)}`}</Text>
                </UnstyledButton>
              );
            })}
          </div>
        )) : (
          <Text size="sm" c="dimmed" ta="center" py={48} px={20}>{readAt ? "这里没有单子。给 Issue 打上 auto:queued 就会出现。" : warnings.length ? "" : "正在读取，或者还没有启用的项目。"}</Text>
        )}
      </ScrollArea>
    </section>
  );
}
