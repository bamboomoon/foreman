import { Button, Code, Collapse, Group as Row, Modal, ScrollArea, Stack, Text, Textarea, UnstyledButton } from "@mantine/core";
import { IconChevronRight } from "@tabler/icons-react";
import { useState } from "react";
import { DEFAULT_PROMPTS, FIXED, PLACEHOLDERS, type PromptStep } from "../shared/prompts.ts";
import { InfoTip, Setting } from "./parts.tsx";

/** 不改就存成空，以后默认的改进了也能跟上 */
export function Prompt({ step, value, onChange, error }: { step: PromptStep; value: string | undefined; onChange(value: string | undefined): void; error: string | undefined }) {
  const [open, setOpen] = useState(false);
  const [showRef, setShowRef] = useState(false);
  return (
    <Setting label="提示词" sub={value === undefined ? "默认" : "已自定义"} error={error}>
      <Button size="xs" variant="default" onClick={() => setOpen(true)}>编辑</Button>
      <Modal opened={open} onClose={() => setOpen(false)} title={<Row gap={6}><Text fw={650} size="sm">提示词</Text><InfoTip label="修改仅保存在草稿中，关闭后需点右上角“保存”生效。" /></Row>} size="lg" centered scrollAreaComponent={ScrollArea.Autosize}>
        <Textarea aria-label="提示词" autosize minRows={8} maxRows={18} value={value ?? DEFAULT_PROMPTS[step]} error={error} onChange={({ currentTarget: { value: text } }) => onChange(text === DEFAULT_PROMPTS[step] ? undefined : text)} />
        <Row justify="space-between" mt={12}>
          <Button variant="subtle" color="gray" size="xs" disabled={value === undefined} onClick={() => onChange(undefined)}>恢复默认</Button>
          <Button size="xs" onClick={() => setOpen(false)}>完成</Button>
        </Row>
        <UnstyledButton mt={14} onClick={() => setShowRef((v) => !v)}>
          <Row gap={4}>
            <IconChevronRight size={13} style={{ transform: showRef ? "rotate(90deg)" : undefined, transition: "transform 140ms ease" }} />
            <Text size="xs" c="dimmed">占位符与固定要求</Text>
          </Row>
        </UnstyledButton>
        <Collapse expanded={showRef}>
          <Stack gap={6} mt={10}>
            {Object.entries(PLACEHOLDERS).map(([name, help]) => <Text key={name} size="xs" c="dimmed" className="text"><Code>{`{{${name}}}`}</Code>{` ${help}`}</Text>)}
            <Text size="xs" className="text report code-block" mt={4}>{FIXED[step]}</Text>
          </Stack>
        </Collapse>
      </Modal>
    </Setting>
  );
}
