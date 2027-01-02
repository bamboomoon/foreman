/** Bug 自动分诊设置：模式、入口标签、每日上限、模型与提示词。改的是草稿，和开发流程一起保存 */
import { ActionIcon, Button, Code, Collapse, Group as Row, Modal, ScrollArea, SegmentedControl, Select, Stack, TagsInput, Text, Textarea, Tooltip, UnstyledButton } from "@mantine/core";
import { IconChevronRight, IconPlus, IconX } from "@tabler/icons-react";
import { useState } from "react";
import { DEFAULT_TRIAGE_PROMPT, FIXED_TRIAGE, TRIAGE_PLACEHOLDERS } from "../shared/prompts.ts";
import { triageModeSchema, type AgentChoice, type TriageSettings as TriageConfig } from "../shared/settings.ts";
import { AgentPicker } from "./AgentPicker.tsx";
import { Count, InfoTip, Panel, Setting } from "./parts.tsx";

const ZONES = Intl.supportedValuesOf("timeZone");
const agentOf = ({ model, thinking, mode }: AgentChoice): AgentChoice => ({ model, ...(thinking && { thinking }), ...(mode && { mode }) });

function withAgent<T extends AgentChoice>(from: T, agent: AgentChoice): T {
  const { thinking: _t, mode: _m, ...rest } = from;
  return { ...rest, ...agent } as T;
}

function withPrompt<T extends { prompt?: string | undefined }>(from: T, prompt: string | undefined): T {
  const { prompt: _p, ...rest } = from;
  return { ...rest, ...(prompt !== undefined && { prompt }) } as T;
}

export function TriageSettings({
  triage,
  fallbackAgent,
  errors,
  onChange,
}: {
  triage: TriageConfig;
  fallbackAgent: AgentChoice;
  errors: Map<string, string>;
  onChange(next: TriageConfig): void;
}) {
  const set = (change: Partial<TriageConfig>) => onChange({ ...triage, ...change });
  const setFallback = (fallback: TriageConfig["fallback"]) => {
    const { fallback: _f, ...rest } = triage;
    onChange({ ...rest, ...(fallback !== undefined && { fallback }) });
  };
  return (
    <Stack gap={16}>
      <Panel title="分诊模式与门禁" hint="开启或恢复后也会检查历史未分诊单。已有分诊结论或带 auto:bug-triaged 的单会跳过。">
        <Setting label="运行模式" hint="仅建议：分诊后全部进待拍板，不自动打 auto:queued；自动放行：经独立核实的 P0/P1 且改动可控的缺陷自动入队">
          <SegmentedControl
            aria-label="分诊模式"
            size="xs"
            value={triage.mode}
            onChange={(v) => {
              const parsed = triageModeSchema.safeParse(v);
              if (parsed.success && parsed.data !== triage.mode) set({ mode: parsed.data });
            }}
            data={[
              { value: "off", label: "关闭" },
              { value: "suggest", label: "仅建议" },
              { value: "auto", label: "自动放行" },
            ]}
          />
        </Setting>
        <Setting label="入口标签" hint="开放的 Issue 命中任一标签即可参与分诊，回车添加；默认 auto:qa、auto:bug" error={errors.get("triage.labels")}>
          <TagsInput
            aria-label="入口标签"
            size="sm"
            w={280}
            placeholder="输入标签后回车"
            value={triage.labels}
            onChange={(labels) => set({ labels: labels.map((l) => l.trim()).filter(Boolean) })}
          />
        </Setting>
        <Setting label="每批分诊数量" hint="同一项目每批共用一个只读会话，逐张给出结论。每批最多 20 张，结束后继续下一批。" error={errors.get("triage.batchSize")}>
          <Count label="每批分诊数量" unit="张" value={triage.batchSize} onChange={(batchSize) => set({ batchSize })} />
        </Setting>
        <Setting label="每日自动放行上限" hint="全队按所选时区自然日计算，超出上限的高价值单自动转为待你拍板" error={errors.get("triage.dailyLimit") ?? errors.get("triage.timezone")}>
          <Row gap={8} wrap="nowrap">
            <Count label="每日自动放行上限" unit="张" value={triage.dailyLimit} onChange={(dailyLimit) => set({ dailyLimit })} />
            <Select
              aria-label="分诊时区"
              size="sm"
              w={180}
              searchable
              allowDeselect={false}
              limit={50}
              data={ZONES.includes(triage.timezone) ? ZONES : [triage.timezone, ...ZONES]}
              value={triage.timezone}
              onChange={(timezone) => { if (timezone) set({ timezone }); }}
            />
          </Row>
        </Setting>
      </Panel>

      <Panel title="分诊模型与指令">
        <Setting label="模型" error={errors.get("triage.agent.model")}>
          <AgentPicker name="分诊" value={agentOf(triage.agent)} onChange={(a) => set({ agent: a })} />
        </Setting>
        <Setting label="备用模型" hint="主模型额度用完或重试失败时自动切换" error={errors.get("triage.fallback.model")}>
          {triage.fallback ? (
            <Row gap={6} wrap="nowrap">
              <AgentPicker name="分诊备用" value={agentOf(triage.fallback)} onChange={(a) => setFallback(withAgent(triage.fallback!, a))} />
              <Tooltip label="移除备用模型">
                <ActionIcon variant="subtle" color="gray" size={30} aria-label="移除分诊备用模型" onClick={() => setFallback(undefined)}>
                  <IconX size={14} />
                </ActionIcon>
              </Tooltip>
            </Row>
          ) : (
            <Button variant="default" size="xs" leftSection={<IconPlus size={13} />} onClick={() => setFallback(agentOf(fallbackAgent))}>
              设置备用模型
            </Button>
          )}
        </Setting>
        {triage.fallback ? (
          <TriagePromptEditor
            label="备用提示词"
            hint="不单独设置时复用主分诊提示词"
            defaultValue={triage.prompt ?? DEFAULT_TRIAGE_PROMPT}
            defaultText="复用主分诊"
            customText="已独立设置"
            resetText="复用主分诊"
            value={triage.fallback.prompt}
            error={errors.get("triage.fallback.prompt")}
            onChange={(prompt) => setFallback(withPrompt(triage.fallback!, prompt))}
          />
        ) : null}
        <Setting label="超时" hint="这么久没有动静就停掉" error={errors.get("triage.timeoutMinutes")}>
          <Count label="分诊的超时" unit="分钟" value={triage.timeoutMinutes} onChange={(timeoutMinutes) => set({ timeoutMinutes })} />
        </Setting>
        <TriagePromptEditor
          value={triage.prompt}
          error={errors.get("triage.prompt")}
          onChange={(prompt) => onChange(withPrompt(triage, prompt))}
        />
      </Panel>
    </Stack>
  );
}

function TriagePromptEditor({
  value,
  onChange,
  error,
  label = "提示词",
  hint,
  defaultValue,
  defaultText = "默认",
  customText = "已自定义",
  resetText = "恢复默认",
}: {
  value: string | undefined;
  onChange(value: string | undefined): void;
  error: string | undefined;
  label?: string;
  hint?: string;
  defaultValue?: string;
  defaultText?: string;
  customText?: string;
  resetText?: string;
}) {
  const [open, setOpen] = useState(false);
  const [showRef, setShowRef] = useState(false);
  const base = defaultValue ?? DEFAULT_TRIAGE_PROMPT;
  return (
    <Setting label={label} hint={hint} sub={value === undefined ? defaultText : customText} error={error}>
      <Button size="xs" variant="default" aria-label={`编辑分诊${label}`} onClick={() => setOpen(true)}>编辑</Button>
      <Modal opened={open} onClose={() => setOpen(false)} title={<Row gap={6}><Text fw={650} size="sm">{`Bug 分诊${label}`}</Text><InfoTip label="修改仅保存在草稿中，关闭后需点右上角“保存”生效。" /></Row>} size="lg" centered scrollAreaComponent={ScrollArea.Autosize}>
        <Textarea aria-label={`分诊${label}`} autosize minRows={8} maxRows={18} value={value ?? base} error={error} onChange={({ currentTarget: { value: text } }) => onChange(text === base ? undefined : text)} />
        <Row justify="space-between" mt={12}>
          <Button variant="subtle" color="gray" size="xs" disabled={value === undefined} onClick={() => onChange(undefined)}>{resetText}</Button>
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
            {Object.entries(TRIAGE_PLACEHOLDERS).map(([name, help]) => <Text key={name} size="xs" c="dimmed" className="text"><Code>{`{{${name}}}`}</Code>{` ${help}`}</Text>)}
            <Text size="xs" className="text report code-block" mt={4}>{FIXED_TRIAGE}</Text>
          </Stack>
        </Collapse>
      </Modal>
    </Setting>
  );
}
