import { Text } from "@mantine/core";

/** 设置页的一行：左边名字和说明，右边控件 */
export const Setting = ({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) => (
  <div className="setting">
    <div><Text size="sm" fw={600}>{label}</Text>{hint ? <Text size="xs" c="dimmed">{hint}</Text> : null}</div>
    <div style={{ flex: "none" }}>{children}</div>
  </div>
);
