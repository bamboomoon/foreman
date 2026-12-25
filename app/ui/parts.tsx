import { NumberInput, Text } from "@mantine/core";

/** 设置页的一行：左边名字和说明，右边控件 */
export const Setting = ({ label, hint, error, children }: { label: string; hint?: string | undefined; error?: string | undefined; children: React.ReactNode }) => (
  <div className="setting">
    <div>
      <Text size="sm" fw={600}>{label}</Text>
      {hint ? <Text size="xs" c="dimmed">{hint}</Text> : null}
      {error ? <Text size="xs" c="red" role="alert">{error}</Text> : null}
    </div>
    <div style={{ flex: "none" }}>{children}</div>
  </div>
);

/** 清空时不替人填，交给校验去报错 */
export const Count = ({ label, value, unit, onChange }: { label: string; value: number; unit: string; onChange(n: number): void }) => (
  <NumberInput aria-label={label} w={120} allowDecimal={false} allowNegative={false} suffix={` ${unit}`} value={Number.isNaN(value) ? "" : value} onChange={(v) => onChange(typeof v === "number" ? v : NaN)} />
);
