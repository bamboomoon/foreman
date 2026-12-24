import { SettingsAction, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { JOB_PLACEHOLDERS, jobRules } from "../shared/jobs.ts";
import { DEFAULT_PROMPTS, FIXED, PLACEHOLDERS, type PromptStep } from "../shared/prompts.ts";
import { Button, Note, Row, useColors } from "./parts.tsx";

/** 不改就存成空，以后默认的改进了也能跟上 */
export function PromptEditor({ step, value, onChange, error }: { step: PromptStep; value: string | undefined; onChange(value: string | undefined): void; error: string | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <SettingsAction label="提示词" hint={value === undefined ? "默认" : "已修改"} error={error ?? null} actionLabel={open ? "收起" : "编辑"} onPress={() => setOpen(!open)} />
      {open ? (
        <View style={{ gap: 12, padding: 16 }}>
          <PromptBox value={value ?? DEFAULT_PROMPTS[step]} onChange={(text) => onChange(text === DEFAULT_PROMPTS[step] ? undefined : text)} wrong={error !== undefined} />
          <Row>
            <Button label="恢复默认" disabled={value === undefined} onPress={() => onChange(undefined)} />
          </Row>
          <Extra placeholders={PLACEHOLDERS} intro="程序会在后面加上这次的具体情况，再加上下面的固定要求，不能改：" rules={FIXED[step]} />
        </View>
      ) : null}
    </>
  );
}

export function JobPrompt({ value, onChange, error }: { value: string; onChange(value: string): void; error: string | undefined }) {
  return (
    <View style={{ gap: 12, padding: 16 }}>
      <PromptBox value={value} onChange={onChange} wrong={error !== undefined} />
      {error ? <Note tone="danger">{error}</Note> : null}
      <Extra placeholders={JOB_PLACEHOLDERS} intro="程序会在后面加上下面的固定要求，不能改：" rules={jobRules({ branch: "{{branch}}", head: "{{head}}", trunk: "{{trunk}}" })} />
    </View>
  );
}

function PromptBox({ value, onChange, wrong }: { value: string; onChange(value: string): void; wrong: boolean }) {
  const colors = useColors();
  return (
    <TextInput
      accessibilityLabel="提示词" multiline value={value} onChangeText={onChange} textAlignVertical="top"
      style={{ minHeight: 160, color: colors.foreground, fontSize: 14, lineHeight: 20, padding: 12, borderWidth: 1, borderRadius: 6, borderColor: wrong ? colors.statusDanger : colors.border }}
    />
  );
}

function Extra({ placeholders, intro, rules }: { placeholders: Record<string, string>; intro: string; rules: string }) {
  const colors = useColors();
  return (
    <>
      <Note>{Object.entries(placeholders).map(([name, help]) => `{{${name}}}　${help}`).join("\n")}</Note>
      <Note>{intro}</Note>
      <View style={{ padding: 12, borderRadius: 6, backgroundColor: colors.surface2 }}>
        <Note>{rules}</Note>
      </View>
    </>
  );
}
