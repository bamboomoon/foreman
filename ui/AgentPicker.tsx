/** 选模型、思考档位和权限模式。列表来自本机的编程工具 */
import { Group as Row, Select } from "@mantine/core";
import { createContext, useContext } from "react";
import { chooseModel, split, type Provider } from "../shared/models.ts";
import type { AgentChoice } from "../shared/settings.ts";

export const Models = createContext<Provider[] | undefined>(undefined);

type PickerProps = { name: string } & (
  | { allowDev?: false; value: AgentChoice; onChange(agent: AgentChoice): void }
  | { allowDev: true; value: AgentChoice | "dev"; onChange(agent: AgentChoice | "dev"): void }
);

export function AgentPicker({ name, value: selected, onChange, allowDev }: PickerProps) {
  const inherited = selected === "dev";
  const value: AgentChoice = inherited ? { model: "dev" } : selected;
  const providers = useContext(Models);
  const at = split(value.model);
  const provider = inherited ? undefined : providers?.find((p) => p.value === at.provider);
  const model = provider?.models.find((m) => m.value === at.model);
  const groups = (providers ?? []).filter((p) => p.state === "ready").map((p) => ({ group: p.label, items: p.models.map((m) => ({ value: `${p.value}/${m.value}`, label: m.label })) }));
  // 别的机器有、本机没有的，也要显示出来
  const known = inherited || groups.some((g) => g.items.some((i) => i.value === value.model));
  const data = known ? groups : [{ group: "现在的设置", items: [{ value: value.model, label: providers ? `${value.model}（本机没有）` : at.model }] }, ...groups];
  if (allowDev) data.unshift({ group: "按认领时的配置", items: [{ value: "dev", label: "沿用开发模型" }] });
  const levels = model?.thinking ?? (value.thinking ? [{ value: value.thinking, label: value.thinking }] : []);
  const modes = provider?.modes ?? [];
  const pick = (choice: string) => {
    if (allowDev && choice === "dev") return onChange("dev");
    const next = split(choice);
    const from = providers?.find((p) => p.value === next.provider);
    if (from && choice !== value.model) onChange(chooseModel(from, next.model, value));
  };
  const change = (key: "thinking" | "mode", picked: string | null) => {
    const { [key]: _old, ...rest } = value;
    onChange({ ...rest, ...(picked && { [key]: picked }) });
  };
  return (
    <Row gap={6} wrap="nowrap">
      <Select aria-label={`${name}的模型`} size="sm" w={204} data={data} value={value.model} allowDeselect={false} searchable error={providers !== undefined && !known} nothingFoundMessage="没有找到" onChange={(v) => { if (v) pick(v); }} />
      {levels.length ? <Select aria-label={`${name}的思考档位`} size="sm" w={96} data={levels} value={value.thinking ?? null} placeholder="默认档位" clearable onChange={(v) => change("thinking", v)} /> : null}
      {modes.length ? <Select aria-label={`${name}的权限模式`} size="sm" w={114} data={modes} value={value.mode ?? null} placeholder="默认模式" clearable onChange={(v) => change("mode", v)} /> : null}
    </Row>
  );
}
