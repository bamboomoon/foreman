/** 编程工具里有哪些提供方和模型，以及换模型后其余几项怎么填 */
import type { AgentChoice } from "./settings.ts";

export interface Option { label: string; value: string }
interface Mode extends Option { unattended: boolean }
interface Model extends Option { thinking: Option[]; preferred: boolean }
export interface Provider extends Option { state: "ready" | "loading" | "unusable"; models: Model[]; modes: Mode[] }

/** Paseo 给的提供方，只写用到的字段 */
interface Entry {
  provider: string; status: string; enabled: boolean; label?: string | undefined;
  models?: { id: string; label: string; isDefault?: boolean | undefined; thinkingOptions?: Thinking[] | undefined }[] | undefined;
  modes?: { id: string; label: string; isUnattended?: boolean | undefined }[] | undefined;
}

interface Thinking { id: string; label: string }

export const providersOf = ({ entries }: { entries: Entry[] }): Provider[] => entries.map((p) => ({
  label: p.label ?? p.provider,
  value: p.provider,
  state: !p.enabled ? "unusable" : p.status === "loading" ? "loading" : p.status === "ready" && p.models?.length ? "ready" : "unusable",
  models: (p.models ?? []).map((m) => ({ label: m.label, value: m.id, preferred: m.isDefault === true, thinking: (m.thinkingOptions ?? []).map((t) => ({ label: t.label, value: t.id })) })),
  modes: (p.modes ?? []).map((m) => ({ label: m.label, value: m.id, unattended: m.isUnattended === true })),
}));

/** 模型名里可能还有斜杠，只在第一个处分开 */
export function split(choice: string): { provider: string; model: string } {
  const at = choice.indexOf("/");
  return at < 0 ? { provider: choice, model: "" } : { provider: choice.slice(0, at), model: choice.slice(at + 1) };
}

/** 换成这个模型；思考档位和权限模式还能用就留着 */
export function chooseModel(provider: Provider, model: string, before: AgentChoice): AgentChoice {
  const thinking = provider.models.find((m) => m.value === model)?.thinking.find((t) => t.value === before.thinking)?.value;
  // 会话没人盯着，原来的模式用不了时选不用确认的
  const mode = (provider.modes.find((m) => m.value === before.mode) ?? provider.modes.find((m) => m.unattended))?.value;
  return { model: `${provider.value}/${model}`, ...(thinking && { thinking }), ...(mode && { mode }) };
}
