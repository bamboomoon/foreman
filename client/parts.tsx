/** 几个页面共用的小零件 */
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsRow, TextInput } from "@getpaseo/plugin/client/ui";
import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Team } from "../shared/settings.ts";

type Colors = PluginSurfaceProps["theme"]["colors"];

export const ThemeContext = createContext<Colors | null>(null);
export const useColors = () => useContext(ThemeContext)!;

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

export function Button({ label, accessibilityLabel = label, onPress, disabled = false, primary = false }: { label: string; accessibilityLabel?: string; onPress(): void; disabled?: boolean; primary?: boolean }) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        paddingVertical: 8, paddingHorizontal: 12, borderRadius: 6, borderWidth: 1,
        borderColor: primary ? colors.accent : colors.border,
        backgroundColor: primary ? colors.accent : pressed ? colors.surface2 : "transparent",
        opacity: disabled ? 0.4 : primary && pressed ? 0.85 : 1,
      })}
    >
      <Text style={{ color: primary ? colors.accentForeground : colors.foreground, fontSize: 14 }}>{label}</Text>
    </Pressable>
  );
}

export function Note({ children, tone = "muted" }: { children: string; tone?: "muted" | "danger" | "warning" | "success" }) {
  const colors = useColors();
  const color = { muted: colors.foregroundMuted, danger: colors.statusDanger, warning: colors.statusWarning, success: colors.statusSuccess }[tone];
  return <Text selectable style={{ color, fontSize: 13, lineHeight: 19 }}>{children}</Text>;
}

export const Row = ({ children }: { children: React.ReactNode }) => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>{children}</View>
);

interface FieldProps { label: string; hint?: string; error?: string | undefined; placeholder?: string; disabled?: boolean }

export function TextField({ value, onChange, onSubmit, width = 220, placeholder, disabled, label, hint, error }: FieldProps & { value: string; onChange(value: string): void; onSubmit?: () => void; width?: number }) {
  const colors = useColors();
  return (
    <SettingsRow label={label} {...(hint && { hint })} error={error ?? null}>
      <TextInput
        accessibilityLabel={label} value={value} onChangeText={onChange} editable={!disabled} placeholder={placeholder} placeholderTextColor={colors.foregroundMuted}
        autoCapitalize="none" autoCorrect={false} onSubmitEditing={onSubmit}
        style={{ width, maxWidth: "100%", color: colors.foreground, fontSize: 14, paddingVertical: 8, paddingHorizontal: 10, borderWidth: 1, borderRadius: 6, borderColor: error ? colors.statusDanger : colors.border }}
      />
    </SettingsRow>
  );
}

/** 空着是 undefined，填的不是数字是 NaN，由设置的校验报错 */
export function NumberField({ value, onChange, ...rest }: FieldProps & { value: number | undefined; onChange(value: number | undefined): void }) {
  const [text, setText] = useState(value === undefined ? "" : String(value));
  const parse = (t: string) => (t.trim() === "" ? undefined : Number(t));
  useEffect(() => {
    // 外面换了值（重新加载、放弃修改）才改正在输入的文字
    if (!Object.is(parse(text), value)) setText(value === undefined || Number.isNaN(value) ? "" : String(value));
  }, [value]);
  return <TextField {...rest} width={100} value={text} onChange={(t) => { setText(t); onChange(parse(t)); }} />;
}

/** 每隔一段时间重读一次；读的时候留着上一次的，不闪 */
export function usePolled<T>(read: () => Promise<T>, everyMs: number): { data: T | undefined; error: string | undefined; reload(): void } {
  const [round, setRound] = useState(0);
  const [data, setData] = useState<T>();
  const state = useLoad(`${round}`, read);
  const reload = useCallback(() => setRound((r) => r + 1), []);
  useEffect(() => {
    const timer = setInterval(reload, everyMs);
    return () => clearInterval(timer);
  }, [reload, everyMs]);
  useEffect(() => { if (state.data !== undefined) setData(state.data); }, [state.data]);
  return { data, error: state.error, reload };
}

export type Loaded<T> = { data?: T; error?: string; loading: boolean; reload(): void };

/** key 变了就重新读；过期的结果丢掉 */
export function useLoad<T>(key: string, read: () => Promise<T>): Loaded<T> {
  const [state, setState] = useState<{ key: string; data?: T; error?: string }>();
  const [round, setRound] = useState(0);
  const latest = useRef(read);
  latest.current = read;
  useEffect(() => {
    let current = true;
    latest.current().then(
      (data) => current && setState({ key, data }),
      (error: unknown) => current && setState({ key, error: messageOf(error) }),
    );
    return () => { current = false; };
  }, [key, round]);
  const reload = useCallback(() => { setState(undefined); setRound((r) => r + 1); }, []);
  const own = state?.key === key ? state : undefined;
  return { loading: !own, reload, ...(own?.data !== undefined && { data: own.data }), ...(own?.error !== undefined && { error: own.error }) };
}

/** 跑一件事：同时只跑一件，失败时留下原因 */
export function useTask() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const run = async (work: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await work();
    } catch (e) {
      setError(messageOf(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, run };
}

/** 保存整份团队设置，返回实际存下的内容；和别人的修改撞上时没有返回值 */
export type Commit = (values: Team) => Promise<Team | undefined>;

export const errorsOf = (checked: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } | undefined }) =>
  new Map((checked.error?.issues ?? []).map((i) => [i.path.join("."), i.message]));

/** 数字框空着时按没填算，由校验报错 */
export const num = (value: number | undefined) => value ?? NaN;

export function SaveBar({ changed, valid, save, discard, label = "保存" }: { changed: boolean; valid: boolean; save(): Promise<void>; discard(): void; label?: string }) {
  const task = useTask();
  return (
    <View style={{ gap: 8 }}>
      <Row>
        <Button primary label={task.busy ? "正在保存…" : label} disabled={!changed || !valid || task.busy} onPress={() => void task.run(save)} />
        <Button label="放弃修改" disabled={!changed || task.busy} onPress={discard} />
        {changed ? <Note tone={valid ? "warning" : "danger"}>{valid ? "有修改没保存" : "有内容填得不对，看标红的地方"}</Note> : null}
      </Row>
      {task.error ? <Note tone="danger">{`没保存成功：${task.error}`}</Note> : null}
    </View>
  );
}

/** 下一级页面的标题。locked：有修改没保存，先不让走 */
export function PageTitle({ title, back, backLabel, locked = false }: { title: string; back(): void; backLabel: string; locked?: boolean }) {
  const colors = useColors();
  const [warned, setWarned] = useState(false);
  return (
    <View style={{ gap: 8 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`返回${backLabel}`} hitSlop={8} onPress={() => (locked ? setWarned(true) : back())} style={{ flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 4 }}>
        <Icon name="ChevronLeft" size={16} color={colors.foregroundMuted} />
        <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{backLabel}</Text>
      </Pressable>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 18, fontWeight: "600" }}>{title}</Text>
      {warned && locked ? <Note tone="danger">有修改没保存，先保存或放弃修改再返回。</Note> : null}
    </View>
  );
}

/** 左边图标和文字，右边状态和按钮；放不下时右边整块换到下一行。手机上只写 flexBasis 不会换行，会把文字压成一条，所以要有 minWidth */
export const Sides = ({ icon, left, children }: { icon: React.ReactNode; left: React.ReactNode; children: React.ReactNode }) => (
  <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: 12, rowGap: 10 }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexGrow: 1, flexShrink: 1, flexBasis: 220, minWidth: 220 }}>
      {icon}
      <View style={{ flex: 1, gap: 2 }}>{left}</View>
    </View>
    <View style={{ maxWidth: "100%" }}><Row>{children}</Row></View>
  </View>
);

/** 列表里的一行：左边名字和说明，右边按钮 */
export function ItemRow({ icon, active, name, status, hint, error, children }: { icon: string; active: boolean; name: string; status: string; hint: string; error?: string | undefined; children: React.ReactNode }) {
  const colors = useColors();
  return (
    <View style={{ paddingVertical: 12, paddingHorizontal: 16 }}>
      <Sides
        icon={<Icon name={icon} size={18} color={active ? colors.accent : colors.foregroundMuted} />}
        left={
          <>
            <Row>
              <Text style={{ color: colors.foreground, fontSize: 14 }}>{name}</Text>
              <Text style={{ color: active ? colors.statusSuccess : colors.statusWarning, fontSize: 12 }}>{status}</Text>
            </Row>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>{hint}</Text>
            {error ? <Note tone="danger">{error}</Note> : null}
          </>
        }
      >
        {children}
      </Sides>
    </View>
  );
}
