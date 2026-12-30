import { Alert, Button, Center, Loader, Stack, Text, Title } from "@mantine/core";
import { Spotlight, spotlight } from "@mantine/spotlight";
import { IconAlertTriangle, IconFolderPlus, IconSearch } from "@tabler/icons-react";
import { useEffect, useState } from "react";
import appIcon from "../assets/icon.svg";
import type { Column } from "../shared/board.ts";
import { visible } from "../shared/format.ts";
import { api, useAction, useDesktop } from "./api.ts";
import { FlowSettings } from "./FlowSettings.tsx";
import { Jobs } from "./Jobs.tsx";
import { idOf, statusOf, TOOLS } from "./model.ts";
import { Settings } from "./Settings.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TicketDetail } from "./TicketDetail.tsx";
import { TicketList } from "./TicketList.tsx";
import { Worktrees } from "./Worktrees.tsx";

export type View = { at: "tickets"; group?: Column } | { at: "project"; repo: string } | { at: "jobs" } | { at: "worktrees" } | { at: "settings" };

export function App() {
  const { state, reload } = useDesktop();
  const [view, setView] = useState<View>({ at: "tickets" });
  const [open, setOpen] = useState<string>();
  /** 改了没保存，离开前要问 */
  const [dirty, setDirty] = useState(false);
  const { busy, run } = useAction();
  const go = (next: View) => {
    if (dirty && !window.confirm("这个项目的设置改了还没保存，离开会丢掉这次修改。要离开吗？")) return false;
    setDirty(false);
    setView(next);
    return true;
  };
  const show = (id: string, group?: Column) => { if (go({ at: "tickets", ...(group && { group }) })) setOpen(id); };
  // 通知和托盘随时会来，要用最新的 go
  useEffect(() => window.foreman.onOpen((at) => show(idOf(at))));

  if (!state) return <Center h="100%"><Loader size="sm" /></Center>;
  const { settings, board, tool } = state;
  const { projects } = settings.machine;
  const addProject = () => run(async () => {
    const dir = await api.pickFolder();
    if (!dir) return;
    const { repo } = await api.addProject(dir);
    await reload();
    go({ at: "project", repo });
  });

  const group = view.at === "tickets" ? view.group : undefined;
  const cards = visible(board.cards, { repo: "", machine: "", allDone: group === "done", includeSkipped: group === "skipped" }, Date.now());
  const shown = cards.filter((c) => !group || c.column === group);
  const order: Column[] = ["attention", "working", "queued", "done", "skipped"];
  const first = order.flatMap((column) => shown.filter((c) => c.column === column))[0];
  const card = shown.find((c) => idOf(c) === open) ?? first;
  const project = view.at === "project" ? projects.find((p) => p.repo === view.repo) : undefined;

  const warnings = [
    ...(state.broken ? [{ text: state.broken }] : []),
    ...(tool.error !== undefined ? [{ text: `连不上 ${TOOLS[settings.tool]}，先等着，不接新单。${tool.error}` }] : []),
    ...state.problems.map(({ repo, message }) => ({ text: `${repo}：${message}` })),
    ...board.projects.flatMap(({ repo, trial }) => (trial?.error ? [{ text: `${repo}：${trial.error}` }] : [])),
  ];
  return (
    <div className="shell" data-wide={view.at !== "tickets" || !projects.length || undefined}>
      <Sidebar state={state} cards={cards} view={view} setView={go} />
      {view.at === "settings" ? <Settings state={state} reload={reload} openProject={(repo) => go({ at: "project", repo })} addProject={addProject} adding={busy} />
        : project ? <FlowSettings key={project.repo} project={project} state={state} reload={reload} setDirty={setDirty} />
        : view.at === "jobs" ? <Jobs jobs={board.jobs} reload={reload} openProject={(repo) => go({ at: "project", repo })} />
        : view.at === "worktrees" ? <Worktrees state={state} reload={reload} openTicket={(repo, ref) => show(idOf({ repo, ref }))} />
        : !projects.length ? (
          <main className="page"><Center h="100%"><Stack align="center" maw={340} gap={10} className="panel panel-pad">
            <img src={appIcon} alt="Foreman" width={52} height={52} />
            <Title order={2} fz={18}>添加首个项目</Title>
            <Text c="dimmed" ta="center" size="xs">选择本地已克隆的代码目录，默认停用，配置后再启用。</Text>
            <Button mt={6} size="sm" leftSection={<IconFolderPlus size={16} />} loading={busy} disabled={state.broken !== undefined} onClick={() => void addProject()}>选代码目录</Button>
            {warnings.map((w) => <Alert key={w.text} color="yellow" icon={<IconAlertTriangle size={16} />} w="100%">{w.text}</Alert>)}
          </Stack></Center></main>
        ) : (
          <>
            <TicketList cards={shown} readAt={board.readAt} warnings={warnings.map((w) => w.text)} open={card && idOf(card)} setOpen={setOpen} search={spotlight.open} />
            <TicketDetail key={card && idOf(card)} card={card} tool={TOOLS[settings.tool]} total={board.total} reload={reload} />
          </>
        )}
      <Spotlight
        shortcut="mod + K" nothingFound="没有找到" highlightQuery scrollable maxHeight={420}
        searchProps={{ leftSection: <IconSearch size={18} />, placeholder: "搜索编号、标题或项目" }}
        actions={board.cards.map((c) => ({ id: idOf(c), label: c.title, description: `${c.repo} #${c.number} · ${statusOf(c)}`, onClick: () => show(idOf(c), c.column === "skipped" ? "skipped" : undefined) }))}
      />
    </div>
  );
}
