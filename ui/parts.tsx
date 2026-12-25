import { Group as Row, NumberInput, Text, Tooltip } from "@mantine/core";
import { IconInfoCircle } from "@tabler/icons-react";

/** 悬停提示图标：把长说明收进 Tooltip，保持界面简洁 */
export const InfoTip = ({ label }: { label: string }) => (
  <Tooltip label={label}>
    <span className="info-tip" tabIndex={0} aria-label={label}>
      <IconInfoCircle size={14} stroke={1.8} />
    </span>
  </Tooltip>
);

/** 功能分块卡片：清晰隔离不同功能区域 */
export const Panel = ({
  title,
  hint,
  action,
  padded = false,
  children,
}: {
  title?: string;
  hint?: string;
  action?: React.ReactNode;
  padded?: boolean;
  children: React.ReactNode;
}) => (
  <section className="panel" aria-label={title}>
    {title || action ? (
      <div className="panel-head">
        <Row gap={6} wrap="nowrap">
          {title ? <Text component="h3" size="sm" fw={650} m={0}>{title}</Text> : null}
          {hint ? <InfoTip label={hint} /> : null}
        </Row>
        {action ? <div style={{ flex: "none" }}>{action}</div> : null}
      </div>
    ) : null}
    <div className={padded ? "panel-pad" : "panel-body"}>{children}</div>
  </section>
);

/** 设置页的一行：左边简洁标题 + 悬停说明，右边控件 */
export const Setting = ({
  label,
  hint,
  sub,
  error,
  children,
}: {
  label: string;
  hint?: string | undefined;
  /** 极短的客观值（如目录路径、状态），直接展示 */
  sub?: string | undefined;
  error?: string | undefined;
  children: React.ReactNode;
}) => (
  <div className="setting">
    <div>
      <Row gap={6} wrap="nowrap">
        <Text size="sm" fw={500}>{label}</Text>
        {hint ? <InfoTip label={hint} /> : null}
      </Row>
      {sub ? <Text size="xs" c="dimmed" mt={2} truncate className="text">{sub}</Text> : null}
      {error ? <Text size="xs" c="red" mt={2} role="alert">{error}</Text> : null}
    </div>
    <div style={{ flex: "none" }}>{children}</div>
  </div>
);

/** 清空时不替人填，交给校验去报错 */
export const Count = ({ label, value, unit, onChange }: { label: string; value: number; unit: string; onChange(n: number): void }) => (
  <NumberInput
    aria-label={label}
    w={120}
    size="sm"
    allowDecimal={false}
    allowNegative={false}
    suffix={` ${unit}`}
    value={Number.isNaN(value) ? "" : value}
    onChange={(v) => onChange(typeof v === "number" ? v : NaN)}
  />
);
