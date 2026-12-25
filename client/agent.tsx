/** 选提供方、模型、思考档位和权限模式，选项来自本机的 Paseo */
import { usePaseo } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { createContext, useContext, useEffect, useState } from "react";
import type { AgentChoice } from "../shared/settings.ts";
import { chooseModel, chooseProvider, providersOf, split, type Option, type Provider } from "../shared/models.ts";
import { messageOf } from "./parts.tsx";

/** 还没读到时是 undefined */
export const ProvidersContext = createContext<Provider[] | undefined>(undefined);

/** 提供方是陆续就绪的，插件重新加载时还会消失一会儿，所以一直跟着 Paseo 的通知更新 */
export function useProviders(): { data: Provider[] | undefined; error: string | undefined } {
  const paseo = usePaseo();
  const [data, setData] = useState<Provider[]>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    let current = true;
    const read = () => paseo.providers.snapshot().then(
      (snapshot) => { if (current) { setData(providersOf(snapshot)); setError(undefined); } },
      (e: unknown) => { if (current) setError(messageOf(e)); },
    );
    const stop = paseo.providers.subscribe(() => void read());
    void read();
    return () => { current = false; stop(); };
  }, [paseo]);
  return { data, error };
}

const DEFAULT = { label: "默认", value: "" };

export function AgentPicker({ value, onChange, errorOf }: { value: AgentChoice; onChange(value: AgentChoice): void; errorOf(field: string): string | undefined }) {
  const providers = useContext(ProvidersContext);
  const now = split(value.model);
  const provider = providers?.find((p) => p.value === now.provider);
  const reading = !providers || provider?.state === "loading";
  const ready = provider?.state === "ready" ? provider : undefined;
  const model = ready?.models.find((m) => m.value === now.model);
  const mode = ready?.modes.find((m) => m.value === value.mode);

  /** 存着的值本机没有时也要显示出来，不能悄悄换掉；还在读时不下结论 */
  const withCurrent = (options: Option[], current: string, label = current) =>
    !current || options.some((o) => o.value === current) ? options : [...options, { label: reading ? label : `${label}（本机没有）`, value: current }];
  const set = (field: "thinking" | "mode", to: string) => {
    const { [field]: _, ...rest } = value;
    onChange(to ? { ...rest, [field]: to } : rest);
  };

  return (
    <>
      <SettingsSelect
        label="提供方" value={now.provider} options={withCurrent((providers ?? []).filter((p) => p.state === "ready"), now.provider, provider?.label)}
        onValueChange={(id) => { const to = providers?.find((p) => p.value === id); if (to && id !== now.provider) onChange(chooseProvider(to, value)); }}
        {...(reading ? { hint: "正在读本机的模型…" } : !ready && { hint: "本机用不了这个提供方，这台机器做到这一步会失败" })}
      />
      <SettingsSelect
        label="模型" value={now.model} options={withCurrent(ready?.models ?? [], now.model)} error={errorOf("model") ?? null}
        onValueChange={(id) => { if (ready && id !== now.model) onChange(chooseModel(ready, id, value)); }}
        {...(ready && !model && { hint: "本机用不了这个模型，这台机器做到这一步会失败" })}
      />
      <SettingsSelect label="思考档位" value={value.thinking ?? ""} options={[DEFAULT, ...withCurrent(model?.thinking ?? [], value.thinking ?? "")]} onValueChange={(to) => set("thinking", to)} />
      <SettingsSelect
        label="权限模式" value={value.mode ?? ""} options={[DEFAULT, ...withCurrent(ready?.modes ?? [], value.mode ?? "")]} onValueChange={(to) => set("mode", to)}
        {...(ready && !mode?.unattended && { hint: "这个模式可能停下来等人确认" })}
      />
    </>
  );
}
