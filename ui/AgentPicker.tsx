/** 选模型、思考档位和权限模式。列表来自本机的编程工具 */
import { Group as Row, Select } from "@mantine/core";
import { createContext, useContext } from "react";
import { chooseModel, split, type Provider } from "../shared/models.ts";
import type { AgentChoice } from "../shared/settings.ts";

export const Models = createContext<Provider[] | undefined>(undefined);

export function AgentPicker({ name, value, onChange }: { name: string; value: AgentChoice; onChange(agent: AgentChoice): void }) {
  const providers = useContext(Models);
  const at = split(value.model);
  const provider = providers?.find((p) => p.value === at.provider);
  const model = provider?.models.find((m) => m.value === at.model);
  const groups = (providers ?? []).filter((p) => p.state === "ready").map((p) => ({ group: p.label, items: p.models.map((m) => ({ value: `${p.value}/${m.value}`, label: m.label })) }));
  // 别的机器有、本机没有的，也要显示出来
  const known = groups.some((g) => g.items.some((i) => i.value === value.model));
  const data = known ? groups : [{ group: "现在的设置", items: [{ value: value.model, label: providers ? `${value.model}（本机没有）` : at.model }] }, ...groups];
  const levels = model?.thinking ?? (value.thinking ? [{ value: value.thinking, label: value.thinking }] : []);
  const modes = provider?.modes ?? [];
  const pick = (choice: string) => {
    const next = split(choice);
    const from = providers?.find((p) => p.value === next.provider);
    if (from && choice !== value.model) onChange(chooseModel(from, next.model, value));
  };
  const change = (key: "thinking" | "mode", picked: string | null) => {
    const { [key]: _old, ...rest } = value;
    onChange({ ...rest, ...(picked && { [key]: picked }) });
  };
  return (
    <Row gap={8} wrap="nowrap">
      <Select aria-label={`${name}的模型`} size="sm" w={220} data={data} value={value.model} allowDeselect={false} searchable error={providers !== undefined && !known} nothingFoundMessage="没有找到" onChange={(v) => { if (v) pick(v); }} />
      {levels.length ? <Select aria-label={`${name}的思考档位`} size="sm" w={100} data={levels} value={value.thinking ?? null} placeholder="默认档位" clearable onChange={(v) => change("thinking", v)} /> : null}
      {modes.length ? <Select aria-label={`${name}的权限模式`} size="sm" w={124} data={modes} value={value.mode ?? null} placeholder="默认模式" clearable onChange={(v) => change("mode", v)} /> : null}
    </Row>
  );
}
