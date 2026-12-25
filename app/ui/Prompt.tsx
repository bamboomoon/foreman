import { Button, Code, Group as Row, Modal, ScrollArea, Text, Textarea } from "@mantine/core";
import { useState } from "react";
import { DEFAULT_PROMPTS, FIXED, PLACEHOLDERS, type PromptStep } from "../../shared/prompts.ts";
import { Setting } from "./parts.tsx";

/** 不改就存成空，以后默认的改进了也能跟上 */
export function Prompt({ step, value, onChange, error }: { step: PromptStep; value: string | undefined; onChange(value: string | undefined): void; error: string | undefined }) {
  const [open, setOpen] = useState(false);
  return (
    <Setting label="提示词" hint={value === undefined ? "用默认的" : "已修改"} error={error}>
      <Button variant="default" onClick={() => setOpen(true)}>编辑</Button>
      <Modal opened={open} onClose={() => setOpen(false)} title="提示词" size="xl" centered scrollAreaComponent={ScrollArea.Autosize}>
        <Textarea aria-label="提示词" autosize minRows={8} maxRows={18} value={value ?? DEFAULT_PROMPTS[step]} error={error} onChange={({ currentTarget: { value: text } }) => onChange(text === DEFAULT_PROMPTS[step] ? undefined : text)} />
        <Row justify="space-between" mt={12}>
          <Button variant="subtle" color="gray" size="xs" disabled={value === undefined} onClick={() => onChange(undefined)}>恢复默认</Button>
          <Button size="xs" onClick={() => setOpen(false)}>好了</Button>
        </Row>
        <Text size="xs" c="dimmed" mt={4}>关掉这里只是记在草稿里，还要点页面右上角的“保存”。</Text>
        <Text size="sm" fw={600} mt={20} mb={6}>可以用的占位符</Text>
        {Object.entries(PLACEHOLDERS).map(([name, help]) => <Text key={name} size="xs" c="dimmed" mb={4} className="text"><Code>{`{{${name}}}`}</Code>{` ${help}`}</Text>)}
        <Text size="sm" fw={600} mt={20} mb={6}>程序会接在后面的固定要求，不能改</Text>
        <Text size="xs" className="text report" p={12} style={{ background: "var(--list)", borderRadius: 8 }}>{FIXED[step]}</Text>
      </Modal>
    </Setting>
  );
}
