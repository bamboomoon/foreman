import { Spotlight, spotlight } from "@mantine/spotlight";
import { IconSearch } from "@tabler/icons-react";
import { useState } from "react";
import { FlowSettings } from "./FlowSettings.tsx";
import { TICKETS, type Group } from "./model.ts";
import { Settings } from "./Settings.tsx";
import { Sidebar } from "./Sidebar.tsx";
import { TicketDetail } from "./TicketDetail.tsx";
import { TicketList } from "./TicketList.tsx";

export type View = { at: "tickets"; group?: Group } | { at: "project"; repo: string } | { at: "settings" };

export function App() {
  const [view, setView] = useState<View>({ at: "tickets" });
  const [open, setOpen] = useState(TICKETS[0]!.id);
  const shown = view.at === "tickets" ? TICKETS.filter((t) => !view.group || t.group === view.group) : [];
  const ticket = shown.find((t) => t.id === open) ?? shown[0];
  return (
    <div className="shell" data-wide={view.at !== "tickets" || undefined}>
      <Sidebar view={view} setView={setView} />
      {view.at === "project" ? <FlowSettings key={view.repo} repo={view.repo} /> : view.at === "settings" ? <Settings openProject={(repo) => setView({ at: "project", repo })} /> : (
        <>
          <TicketList tickets={shown} open={ticket?.id} setOpen={setOpen} search={spotlight.open} />
          <TicketDetail key={ticket?.id} ticket={ticket} />
        </>
      )}
      <Spotlight
        shortcut="mod + K" nothingFound="没有找到" highlightQuery scrollable maxHeight={420}
        searchProps={{ leftSection: <IconSearch size={18} />, placeholder: "搜索编号、标题或项目" }}
        actions={TICKETS.map((t) => ({
          id: t.id, label: t.title, description: `${t.repo} #${t.number} · ${t.status}`,
          onClick: () => { setView({ at: "tickets" }); setOpen(t.id); },
        }))}
      />
    </div>
  );
}
