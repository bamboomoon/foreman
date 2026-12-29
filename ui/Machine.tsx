/** 一个项目在这台电脑上怎么跑，以及设置 Issue */
import { Alert, Button, Group as Row, NumberInput, Select, Stack, Switch, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import type { DesktopState } from "../shared/desktop.ts";
import { trialText } from "../shared/format.ts";
import type { ProjectEntry } from "../shared/settings.ts";
import { api, openUrl, useAction } from "./api.ts";
import { Panel, Setting } from "./parts.tsx";

export const MODES: { value: ProjectEntry["mode"]; label: string }[] = [{ value: "on", label: "启用" }, { value: "dry", label: "只读试跑" }, { value: "off", label: "停用" }];

/** locked：开发流程改了没保存。换设置 Issue 会重新读流程，先拦住 */
export function Machine({ project, state, reload, locked = false }: { project: ProjectEntry; state: DesktopState; reload(): Promise<void>; locked?: boolean }) {
  const { repo, issue, mode } = project;
  const { busy, run } = useAction();
  const [number, setNumber] = useState("");
  const { settings, board } = state;
  const save = (next: ProjectEntry) => api.saveSettings({ ...settings, machine: { ...settings.machine, projects: settings.machine.projects.map((p) => (p.repo === repo ? next : p)) } });
  const act = (action: () => Promise<unknown>, done?: string) => void run(async () => { await action(); await reload(); }, done);
  const problem = state.problems.find((p) => p.repo === repo)?.message;
  const cards = board.cards.filter((c) => c.repo === repo);
  const trial = trialText({ ...board.projects.find((p) => p.repo === repo)?.trial, ...(problem !== undefined && { error: problem }) }, cards, Date.now());
  const chosen = Number(number.replace("#", "").trim());

  return (
    <Stack gap={16}>
      {mode === "dry" ? <Alert radius="md" color={trial.tone === "danger" ? "red" : "blue"}>{trial.text}</Alert> : problem ? <Alert radius="md" color="red">{problem}</Alert> : null}

      <Panel title="本机运行">
        <Setting label="代码目录" sub={project.dir}>{null}</Setting>
        <Setting label="运行方式" hint="只读试跑：只读一遍并写出启用后会做什么，不做任何修改">
          <Select aria-label="运行方式" size="sm" w={140} data={MODES} value={mode} allowDeselect={false} disabled={busy} onChange={(v) => { if (v && v !== mode) act(() => api.setMode(repo, v as ProjectEntry["mode"])); }} />
        </Setting>
        <Setting label="并发上限" hint="空着表示只受本机合计上限限制">
          <NumberInput
            key={project.limit}
            aria-label={`${repo} 同时最多几张单`}
            size="sm"
            w={140}
            min={1}
            allowDecimal={false}
            placeholder="不限"
            suffix=" 张"
            defaultValue={project.limit ?? ""}
            disabled={busy}
            onBlur={(e) => {
              const limit = parseInt(e.currentTarget.value, 10) || undefined;
              const { limit: old, ...rest } = project;
              if (limit !== old) act(() => save({ ...rest, ...(limit !== undefined && { limit }) }));
            }}
          />
        </Setting>
        <Setting label="参与定时任务" hint="关掉后，这台机器不去抢定时任务">
          <Switch aria-label="参与定时任务" checked={project.jobs} disabled={busy} onChange={(e) => { const jobs = e.currentTarget.checked; act(() => save({ ...project, jobs })); }} />
        </Setting>
        <Setting label="参与 Bug 自动分诊" hint="关掉后，这台机器不去抢 Bug 自动分诊">
          <Switch aria-label="参与 Bug 自动分诊" checked={project.triage} disabled={busy} onChange={(e) => { const triage = e.currentTarget.checked; act(() => save({ ...project, triage })); }} />
        </Setting>
      </Panel>

      <Panel title="团队设置 Issue" hint={`全队共用的流程配置存在 ${repo} 的一张 Issue 里，请勿关闭或手动修改。`}>
        {issue === undefined ? (
          <>
            <Setting label="新建设置 Issue" hint="第一台机器点新建，会把当前开发流程写入新 Issue">
              <Button size="xs" disabled={busy || locked} onClick={() => act(() => api.createIssue(repo), "已新建设置 Issue")}>新建</Button>
            </Setting>
            <Setting label="绑定已有 Issue" hint="填入其他机器使用的设置 Issue 编号，将同步其开发流程">
              <Row gap={8} wrap="nowrap">
                <TextInput aria-label="设置 Issue 的编号" size="sm" w={104} placeholder="#编号" value={number} onChange={(e) => setNumber(e.currentTarget.value)} />
                <Button size="sm" variant="default" disabled={busy || locked || !Number.isInteger(chosen) || chosen <= 0} onClick={() => act(() => api.useIssue(repo, chosen))}>使用</Button>
              </Row>
            </Setting>
            {locked ? <Text size="xs" c="dimmed" pb={10}>有未保存的流程改动，请先保存或放弃后再切换。</Text> : null}
          </>
        ) : (
          <Setting label={`已绑定 #${issue}`}>
            <Row gap={8}>
              {mode === "on" ? null : (
                <Button size="xs" variant="subtle" color="gray" disabled={busy || locked} onClick={() => { const { issue: _old, ...rest } = project; act(() => save(rest)); }}>
                  换一张
                </Button>
              )}
              <Button size="xs" variant="default" onClick={() => openUrl(`https://github.com/${repo}/issues/${issue}`)}>{`打开 #${issue}`}</Button>
            </Row>
          </Setting>
        )}
      </Panel>
    </Stack>
  );
}
