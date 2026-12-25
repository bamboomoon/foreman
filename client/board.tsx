/** 任务面板：一张卡片是一张单 */
import { useRpc, useSettings, type PluginScreenProps, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, ProviderIcon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { COLUMNS, type Board, type Card, type Column, type Command, type JobCard } from "../shared/board.ts";
import { boardRpc, chooseRpc, commandRpc, machineSettings, runJobRpc } from "../shared/rpc.ts";
import { scheduleText } from "../shared/jobs.ts";
import { fillOf, raisedOf, timeText, trialText, visible, whenText, type Filter } from "../shared/format.ts";
import { split } from "../shared/models.ts";
import { Button, Note, Row, Sides, ThemeContext, useColors, usePolled, useTask } from "./parts.tsx";

export const BOARD = "board";

export function BoardItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  const read = useRpc(boardRpc);
  const { data } = usePolled(() => read({}), 30_000);
  const waiting = data?.cards.filter((c) => c.column === "attention").length ?? 0;
  return <SidebarRow icon="HardHat" active={currentScreen?.screenId === BOARD} label={waiting ? `Foreman（${waiting} 张待处理）` : "Foreman"} onPress={() => openScreen({ screenId: BOARD })} />;
}

const COMMANDS: Record<Command, { label: string; confirm?: string }> = {
  continue: { label: "继续" },
  release: { label: "换机器", confirm: "这台机器停手，等另一台机器接着做。没有别的机器时会一直等着。" },
  stop: { label: "停手", confirm: "程序不再管这个 PR，会话会停掉，代码和 PR 都留着。" },
  close: { label: "不做了", confirm: "会关闭这张 Issue，并停掉会话。" },
  unqueue: { label: "取消排队" },
};
const REOPEN = { label: "重新处理", confirm: "程序重新接手这个 PR，处理新评论、冲突和新提交，次数从零算。想让它改什么，先在 PR 上评论。" };
const buttonOf = (card: Card, command: Command) => (card.column === "done" && command === "continue" ? REOPEN : COMMANDS[command]);

const LOOK: Record<Column, { icon: string; tone: "foregroundMuted" | "accent" | "statusWarning" | "statusSuccess"; empty: string; hint: string }> = {
  queued: { icon: "CircleDashed", tone: "foregroundMuted", empty: "没有排队的单", hint: "给 Issue 打上 auto:queued 就会出现在这里" },
  working: { icon: "CircleDot", tone: "accent", empty: "没有进行中的单", hint: "有空名额时会自动开始排队的单" },
  attention: { icon: "CircleAlert", tone: "statusWarning", empty: "没有等你处理的单", hint: "有问题要你决定或失败时会出现在这里" },
  done: { icon: "CircleCheck", tone: "statusSuccess", empty: "最近没有完成的单", hint: "PR 可以合并时会出现在这里" },
};

/** 手机上一次只看得到一两块，要人处理的放最前 */
const PHONE_ORDER: Column[] = ["attention", "working", "queued", "done"];

export function BoardScreen({ theme, layout, navigation }: PluginScreenProps) {
  const read = useRpc(boardRpc);
  const { data, error, reload } = usePolled(() => read({}), 5000);
  const [filter, setFilter] = useState<Filter>({ repo: "", machine: "", allDone: false });
  const openWorkspace = navigation && ((workspaceId: string) => navigation.openWorkspace({ workspaceId }));
  const cards = data ? visible(data.cards, filter, Date.now()) : [];
  const jobs = data?.jobs.filter((j) => !filter.repo || j.repo === filter.repo) ?? [];
  const hidden = data ? visible(data.cards, { ...filter, allDone: true }, Date.now()).length - cards.length : 0;
  const jobList = data && jobs.length ? <Jobs jobs={jobs} showRepo={data.projects.length > 1} openWorkspace={openWorkspace} reload={reload} /> : null;
  return (
    <ThemeContext value={theme.colors}>
      <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{ flexGrow: 1, gap: 16, padding: 16 }}>
        {error ? <Note tone="danger">{`读不到任务：${error}`}</Note> : null}
        {!data ? (error ? null : <Note>正在读任务…</Note>) : !data.projects.length ? (
          <Note>还没有启用的项目。到 Settings → Plugins → Foreman 里添加。</Note>
        ) : (
          <>
            <Header board={data} filter={filter} setFilter={setFilter} />
            {layout.compact ? null : jobList}
            {layout.compact && !cards.length ? <Note>{`现在没有单。${LOOK.queued.hint}`}</Note> : null}
            <Columns compact={layout.compact}>
              {(layout.compact ? PHONE_ORDER : (Object.keys(COLUMNS) as Column[])).map((column) => {
                const own = cards.filter((c) => c.column === column);
                return (
                  <ColumnView
                    key={column} column={column} count={own.length} compact={layout.compact}
                    extra={column === "done" && (hidden > 0 || filter.allDone) ? { label: filter.allDone ? "全部" : "7 天", hint: filter.allDone ? "只看最近 7 天" : `还有 ${hidden} 张更早的，点这里全部显示`, onPress: () => setFilter({ ...filter, allDone: !filter.allDone }) } : undefined}
                  >
                    {own.map((card) => <CardView key={`${card.repo}/${card.ref}`} card={card} openWorkspace={openWorkspace} reload={reload} />)}
                  </ColumnView>
                );
              })}
            </Columns>
            {layout.compact ? jobList : null}
          </>
        )}
      </ScrollView>
    </ThemeContext>
  );
}

/** 定时任务：上次怎么样、下次什么时候 */
function Jobs({ jobs, showRepo, openWorkspace, reload }: { jobs: JobCard[]; showRepo: boolean; openWorkspace: ((id: string) => void) | undefined; reload(): void }) {
  const colors = useColors();
  return (
    <View style={{ borderRadius: 8, backgroundColor: colors.surface1, padding: 12, gap: 8 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>定时任务</Text>
      {jobs.map((job) => <JobRow key={`${job.repo}/${job.id}`} job={job} showRepo={showRepo} openWorkspace={openWorkspace} reload={reload} />)}
    </View>
  );
}

const JOB_TONE = { running: "accent", quota: "statusWarning", ok: "statusSuccess", failed: "statusDanger", skipped: "foregroundMuted" } as const;

function JobRow({ job, showRepo, openWorkspace, reload }: { job: JobCard; showRepo: boolean; openWorkspace: ((id: string) => void) | undefined; reload(): void }) {
  const colors = useColors();
  const run = useRpc(runJobRpc);
  const task = useTask();
  const { workspaceId, last } = job;
  const now = Date.now();
  return (
    <View style={{ gap: 6, paddingVertical: 10, paddingHorizontal: 14, borderRadius: 8, backgroundColor: raisedOf(colors) }}>
      <Sides
        icon={<Icon name="CalendarClock" size={16} color={job.enabled ? colors.accent : colors.foregroundMuted} />}
        left={
          <>
            <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>{showRepo ? `${job.name} · ${job.repo}` : job.name}</Text>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>{`${scheduleText(job)} · ${job.next === undefined ? "已暂停" : `下次 ${whenText(job.next, now)}`}`}</Text>
          </>
        }
      >
        <Text style={{ color: last ? colors[JOB_TONE[last.status]] : colors.foregroundMuted, fontSize: 12 }}>{last ? `${last.text} · ${last.by} · ${whenText(last.at, now)}` : "还没有运行过"}</Text>
        {job.issue === undefined ? null : <Chip icon={<Icon name="ScrollText" size={12} color={colors.accent} />} label="记录" href={`https://github.com/${job.repo}/issues/${job.issue}`} />}
        {workspaceId !== undefined && openWorkspace ? <Button label="打开会话" onPress={() => openWorkspace(workspaceId)} /> : null}
        {job.canRun ? (
          <Button label={task.busy ? "正在启动…" : "立即跑一次"} accessibilityLabel={`立即跑一次${job.name}`} disabled={task.busy} onPress={() => void task.run(async () => { await run({ repo: job.repo, id: job.id }); reload(); })} />
        ) : null}
      </Sides>
      {task.error ? <Note tone="danger">{task.error}</Note> : null}
    </View>
  );
}

/** 手机上竖着排；宽屏并排，放不下时横向滚动 */
const Columns = ({ compact, children }: { compact: boolean; children: React.ReactNode }) =>
  compact ? <View style={{ gap: 12 }}>{children}</View> : <ScrollView horizontal style={{ flexGrow: 1 }} contentContainerStyle={{ width: "100%", minWidth: 1000, gap: 12 }}>{children}</ScrollView>;

function ColumnView({ column, count, compact, extra, children }: { column: Column; count: number; compact: boolean; extra: { label: string; hint: string; onPress(): void } | undefined; children: React.ReactNode }) {
  const colors = useColors();
  const [folded, setFolded] = useState(false);
  const { icon, tone, empty, hint } = LOOK[column];
  const narrow = folded && !compact;
  return (
    <View style={{ gap: 12, padding: 12, borderRadius: 8, backgroundColor: colors.surface1, ...(!compact && (narrow ? { width: 48, alignItems: "center" } : { flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 })) }}>
      <View style={{ flexDirection: narrow ? "column" : "row", alignItems: "center", gap: 8, minHeight: 24 }}>
        <Icon name={icon} size={16} color={colors[tone]} />
        {narrow ? null : <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors.foreground, fontSize: 15, fontWeight: "600" }}>{COLUMNS[column]}</Text>}
        <Text style={{ color: colors.foregroundMuted, fontSize: 15 }}>{count}</Text>
        {narrow ? null : <View style={{ flex: 1 }} />}
        {extra && !folded ? (
          <Pressable accessibilityRole="button" accessibilityLabel={extra.hint} hitSlop={8} onPress={extra.onPress}><Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{extra.label}</Text></Pressable>
        ) : null}
        {compact && !count ? null : (
          <Pressable accessibilityRole="button" accessibilityLabel={`${folded ? "展开" : "收起"}${COLUMNS[column]}`} hitSlop={8} onPress={() => setFolded(!folded)}>
            <Icon name={compact ? (folded ? "ChevronDown" : "ChevronUp") : folded ? "UnfoldHorizontal" : "FoldHorizontal"} size={16} color={colors.foregroundMuted} />
          </Pressable>
        )}
      </View>
      {folded ? null : count ? children : compact ? null : (
        <View style={{ alignItems: "center", gap: 8, paddingVertical: 28, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1, borderStyle: "dashed", borderColor: colors.border }}>
          <Icon name={icon} size={22} color={colors.foregroundMuted} />
          <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600", textAlign: "center" }}>{empty}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18, textAlign: "center" }}>{hint}</Text>
        </View>
      )}
    </View>
  );
}

/** 卡片上的小标签；给了 href 就能点开 */
function Chip({ icon, label, href }: { icon: React.ReactNode; label: string; href?: string }) {
  const colors = useColors();
  const text = <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, flexShrink: 1 }}>{label}</Text>;
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5, paddingVertical: 3, paddingHorizontal: 8, borderRadius: 999, backgroundColor: fillOf(colors, 6) }}>
      {icon}
      {href ? <ExternalLink href={href}>{text}</ExternalLink> : text}
    </View>
  );
}

function Header({ board, filter, setFilter }: { board: Board; filter: Filter; setFilter(filter: Filter): void }) {
  const colors = useColors();
  const settings = useSettings(machineSettings);
  const task = useTask();
  const machines = [...new Set(board.cards.flatMap((c) => c.machine?.name ?? []))].sort();
  const ready = settings.status === "ready" ? settings : undefined;
  const paused = ready?.values.paused ?? false;
  const toggle = () => task.run(async () => {
    if (!ready || !(await ready.save({ ...ready.values, paused: !paused }, ready.revision))) throw new Error("没保存成功，再试一次");
  });
  const flags = board.projects.flatMap((p) => (p.paused ? [`${p.repo} 开发流程已暂停`] : []));
  const trials = board.projects.flatMap((p) => (p.trial ? [{ repo: p.repo, ...trialText(p.trial, board.cards.filter((c) => c.repo === p.repo), Date.now()) }] : []));
  return (
    <View style={{ gap: 10 }}>
      <Row>
        <Text style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>{`本机名额 ${board.used}/${board.total ?? "不限"}`}</Text>
        {board.projects.filter((p) => p.limit !== undefined).map((p) => <Note key={p.repo}>{`${p.repo} ${p.used}/${p.limit}`}</Note>)}
        <Button label={paused ? "恢复这台机器" : "暂停这台机器"} disabled={!ready || task.busy} onPress={() => void toggle()} />
        {paused ? <Note tone="warning">已暂停：不开始新单，也不开新会话</Note> : null}
        {flags.map((f) => <Note key={f} tone="warning">{f}</Note>)}
      </Row>
      {trials.map(({ repo, text, tone }) => <Note key={repo} tone={tone}>{`${repo} 只读试跑：${text}`}</Note>)}
      {task.error ? <Note tone="danger">{task.error}</Note> : null}
      {board.projects.length > 1 ? <Chips all="全部项目" options={board.projects.map((p) => p.repo)} value={filter.repo} onChange={(repo) => setFilter({ ...filter, repo })} /> : null}
      {machines.length > 1 ? <Chips all="全部机器" options={machines} value={filter.machine} onChange={(machine) => setFilter({ ...filter, machine })} /> : null}
    </View>
  );
}

function Chips({ all, options, value, onChange }: { all: string; options: string[]; value: string; onChange(value: string): void }) {
  const colors = useColors();
  return (
    <Row>
      {["", ...options].map((option) => {
        const on = option === value;
        return (
          <Pressable
            key={option} accessibilityRole="button" accessibilityState={{ selected: on }} onPress={() => onChange(option)}
            style={{ paddingVertical: 5, paddingHorizontal: 10, borderRadius: 999, borderWidth: 1, borderColor: on ? colors.accent : "transparent", backgroundColor: fillOf(colors, on ? 10 : 6) }}
          >
            <Text style={{ color: on ? colors.foreground : colors.foregroundMuted, fontSize: 13 }}>{option || all}</Text>
          </Pressable>
        );
      })}
    </Row>
  );
}

function CardView({ card, openWorkspace, reload }: { card: Card; openWorkspace: ((id: string) => void) | undefined; reload(): void }) {
  const colors = useColors();
  const send = useRpc(commandRpc);
  const task = useTask();
  const [asking, setAsking] = useState<Command>();
  const { repo, ref, workspaceId } = card;
  const run = (command: Command) => task.run(async () => {
    await send({ repo, ref, command });
    setAsking(undefined);
    reload();
  });
  const open = workspaceId !== undefined && openWorkspace ? () => openWorkspace(workspaceId) : undefined;
  const { icon, tone } = LOOK[card.column];
  const isPr = ref.startsWith("pr:");
  return (
    <View style={{ gap: 10, padding: 14, borderRadius: 8, backgroundColor: raisedOf(colors), shadowColor: "#000", shadowOpacity: 0.08, shadowRadius: 3, shadowOffset: { width: 0, height: 1 }, elevation: 1 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`打开 #${card.number} 的工作区`} disabled={!open} onPress={open} style={{ gap: 6 }}>
        <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{`${repo} › #${card.number}`}</Text>
        <View style={{ flexDirection: "row", gap: 8 }}>
          <View style={{ height: 21, justifyContent: "center" }}><Icon name={icon} size={14} color={colors[tone]} /></View>
          <Text style={{ flex: 1, color: colors.foreground, fontSize: 15, fontWeight: "600", lineHeight: 21 }}>{card.title}</Text>
        </View>
        <Text style={{ color: colors.foreground, fontSize: 13, lineHeight: 19 }}>{card.step}</Text>
        {card.plan ? <Note tone="success">{`启用后会：${card.plan}`}</Note> : null}
        {card.todo ? <Note tone="warning">{`需要你：${card.todo}，再点“继续”`}</Note> : null}
        {card.hints.map((hint) => <Note key={hint} tone="warning">{hint}</Note>)}
      </Pressable>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
        {card.models.map((m) => <Chip key={m} icon={<ProviderIcon provider={split(m).provider} size={12} color={colors.foreground} />} label={split(m).model || m} />)}
        {isPr ? null : <Chip icon={<Icon name="CircleDot" size={12} color={colors.accent} />} label="Issue" href={card.url} />}
        {card.pr ? <Chip icon={<Icon name="GitPullRequest" size={12} color={colors.accent} />} label={`PR #${card.pr.number}`} href={card.pr.url} /> : null}
        {card.machine ? <Chip icon={<Icon name="Monitor" size={12} color={colors.foregroundMuted} />} label={card.machine.mine ? "本机" : card.machine.name} /> : null}
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{timeText(card, Date.now())}</Text>
      {card.writers.length ? <Writers card={card} reload={reload} /> : null}
      {asking ? (
        <View style={{ gap: 8 }}>
          <Note>{buttonOf(card, asking).confirm ?? ""}</Note>
          <Row>
            <Button primary label={`确定${buttonOf(card, asking).label}`} disabled={task.busy} onPress={() => void run(asking)} />
            <Button label="取消" disabled={task.busy} onPress={() => setAsking(undefined)} />
          </Row>
        </View>
      ) : card.commands.length ? (
        <Row>
          {card.commands.map((c) => <Button key={c} label={buttonOf(card, c).label} disabled={task.busy} onPress={() => (buttonOf(card, c).confirm ? setAsking(c) : void run(c))} />)}
        </Row>
      ) : null}
      {task.error ? <Note tone="danger">{task.error}</Note> : null}
    </View>
  );
}

/** 返工回原会话时回到哪个 */
function Writers({ card, reload }: { card: Card; reload(): void }) {
  const choose = useRpc(chooseRpc);
  const task = useTask();
  const [open, setOpen] = useState(false);
  const label = (w: Card["writers"][number]) => [w.title, w.model].filter(Boolean).join(" · ");
  const current = card.writers.find((w) => w.current);
  if (!open) return <Row><Note>{`接着改时回到：${current ? label(current) : ""}`}</Note><Button label="改选" onPress={() => setOpen(true)} /></Row>;
  return (
    <View style={{ gap: 6 }}>
      <Note>接着改时回到哪个会话？</Note>
      {card.writers.map((w) => (
        <Button
          key={w.id} label={`${w.current ? "✓ " : ""}${label(w)}`} disabled={task.busy}
          onPress={() => void task.run(async () => {
            if (!w.current) await choose({ repo: card.repo, ref: card.ref, session: w.id });
            setOpen(false);
            reload();
          })}
        />
      ))}
      {task.error ? <Note tone="danger">{task.error}</Note> : null}
    </View>
  );
}
