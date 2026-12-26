import "@mantine/core/styles.css";
import "@mantine/notifications/styles.css";
import "@mantine/spotlight/styles.css";
import "./app.css";
import { ActionIcon, Button, createTheme, MantineProvider, Tooltip } from "@mantine/core";
import { Notifications } from "@mantine/notifications";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";

const theme = createTheme({
  fontFamily: "-apple-system, BlinkMacSystemFont, 'SF Pro Text', 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif",
  primaryColor: "indigo",
  defaultRadius: "md",
  cursorType: "pointer",
  headings: { fontWeight: "650" },
  components: {
    Button: Button.extend({
      defaultProps: { radius: "md" },
      styles: (_theme, props) => ({
        root: {
          fontWeight: 500,
          ...(props.size === "xs" && { height: 30, paddingInline: 12, minWidth: 60 }),
          ...(props.size === "sm" && { height: 36, paddingInline: 14, minWidth: 68 }),
        },
      }),
    }),
    ActionIcon: ActionIcon.extend({
      defaultProps: { radius: "md" },
    }),
    Tooltip: Tooltip.extend({
      defaultProps: {
        withArrow: true,
        arrowSize: 6,
        openDelay: 120,
        multiline: true,
        maw: 260,
        fz: "xs",
      },
    }),
  },
});

createRoot(document.getElementById("root")!).render(
  <MantineProvider theme={theme} defaultColorScheme="auto">
    <Notifications position="bottom-right" />
    <App />
  </MantineProvider>,
);
