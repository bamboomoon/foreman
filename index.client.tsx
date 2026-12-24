import type { PluginClientContext } from "@getpaseo/plugin/client";
import { BOARD, BoardItem, BoardScreen } from "./client/board.tsx";
import { SettingsScreen } from "./client/settings.tsx";

export default function contribute(client: PluginClientContext) {
  const remove = [
    client.addSettingsScreen({ id: "settings", title: "设置", icon: "HardHat", Component: SettingsScreen }),
    client.addScreen({ id: BOARD, title: "Foreman", Component: BoardScreen }),
    client.addSidebarHeaderItem({ id: BOARD, title: "Foreman", Component: BoardItem }),
  ];
  return async () => {
    for (const cleanup of remove) await cleanup();
  };
}
