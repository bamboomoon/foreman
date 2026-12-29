import { Alert, Badge, Group as Row, Kbd, ScrollArea, Text, Tooltip, UnstyledButton } from "@mantine/core";
import { IconSearch } from "@tabler/icons-react";
import type { Card, Column } from "../shared/board.ts";
import { bugBadgeOf, GROUPS, idOf, shortName, statusOf, timeOf } from "./model.ts";

const MAC = navigator.platform.startsWith("Mac");

export function TicketList({ cards, readAt, warnings, open, setOpen, search }: { cards: Card[]; readAt: number; warnings: string[]; open: string | undefined; setOpen(id: string): void; search(): void }) {
  const groups = (Object.keys(GROUPS) as Column[]).map((group) => ({ group, own: cards.filter((c) => c.column === group) })).filter((g) => g.own.length);
  return (
    <section className="list" aria-label="单子">
      <UnstyledButton onClick={search} className="search-trigger">
        <Row justify="space-between" wrap="nowrap">
          <Row gap={8}><IconSearch size={14} color="var(--muted)" /><Text size="xs" c="dimmed">搜索单子</Text></Row>
          <Kbd size="xs">{MAC ? "⌘ K" : "Ctrl K"}</Kbd>
        </Row>
      </UnstyledButton>
      <ScrollArea flex={1} scrollbarSize={5} px={8} pb={8}>
        {warnings.map((text) => <Alert key={text} color="yellow" radius="md" p={10} mb={8} className="text"><Text size="xs">{text}</Text></Alert>)}
        {groups.length ? groups.map(({ group, own }) => (
          <div key={group}>
            <Row justify="space-between" px={10} pt={10} pb={5}>
              <Text size="xs" fw={600} c="dimmed">{GROUPS[group]}</Text>
              <Text size="xs" c="dimmed">{own.length}</Text>
            </Row>
            {own.map((c) => {
              const active = idOf(c) === open || undefined;
              const badge = bugBadgeOf(c.bug);
              return (
                <UnstyledButton key={idOf(c)} className="row" data-active={active} aria-current={active} onClick={() => setOpen(idOf(c))}>
                  <Row justify="space-between" align="flex-start" wrap="nowrap" gap={6}>
                    <Text size="sm" fw={600} lh={1.35} lineClamp={2} style={{ minWidth: 0 }}>{c.title}</Text>
                    {badge ? <Badge size="xs" variant="light" color={badge.color} tt="none" style={{ flex: "none", marginTop: 2 }}>{badge.label}</Badge> : null}
                  </Row>
                  <Row justify="space-between" wrap="nowrap" gap={8} mt={5}>
                    <Text size="xs" c={group === "attention" ? "var(--warn)" : "dimmed"} truncate>{statusOf(c)}</Text>
                    {group === "working" && c.triage?.state !== "triaging" ? (
                      <Tooltip label={c.stages.map((s) => s.state).join(" / ")} disabled>
                        <span className="steps" aria-hidden>{c.stages.map((s, i) => <span key={i} data-state={s.state} />)}</span>
                      </Tooltip>
                    ) : null}
                  </Row>
                  <Text size="xs" c="dimmed" mt={3} truncate>{`${shortName(c.repo)} #${c.number} · ${timeOf(c)}`}</Text>
                </UnstyledButton>
              );
            })}
          </div>
        )) : (
          <Text size="xs" c="dimmed" ta="center" py={48} px={20}>
            {readAt ? "暂无单子，给 Issue 打上 auto:queued 即可入队" : warnings.length ? "" : "正在读取…"}
          </Text>
        )}
      </ScrollArea>
    </section>
  );
}
