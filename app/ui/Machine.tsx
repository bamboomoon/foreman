/** 一个项目在这台电脑上怎么跑，以及设置 Issue */
import { Alert, Button, Group as Row, NumberInput, Select, Switch, Text, TextInput } from "@mantine/core";
import { useState } from "react";
import type { DesktopState } from "../../shared/desktop.ts";
import { trialText } from "../../shared/format.ts";
import type { ProjectEntry } from "../../shared/settings.ts";
import { api, openUrl, useAction } from "./api.ts";
import { Setting } from "./parts.tsx";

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
    <>
      <Setting label="代码目录" hint={project.dir}>{null}</Setting>
      <Setting label="运行方式" hint="只读试跑：只读一遍，写出启用后会做什么，什么都不改">
        <Select aria-label="运行方式" w={140} data={MODES} value={mode} allowDeselect={false} disabled={busy} onChange={(v) => { if (v && v !== mode) act(() => api.setMode(repo, v as ProjectEntry["mode"])); }} />
      </Setting>
      {mode === "dry" ? <Alert my={12} color={trial.tone === "danger" ? "red" : "blue"}>{trial.text}</Alert> : problem ? <Alert my={12} color="red">{problem}</Alert> : null}
      <Setting label="同时最多几张单" hint="空着表示只受本机合计上限限制">
        <NumberInput
          key={project.limit} aria-label={`${repo} 同时最多几张单`} w={140} min={1} allowDecimal={false} placeholder="不限" suffix=" 张" defaultValue={project.limit ?? ""} disabled={busy}
          onBlur={(e) => {
            const limit = parseInt(e.currentTarget.value, 10) || undefined;
            const { limit: old, ...rest } = project;
            if (limit !== old) act(() => save({ ...rest, ...(limit !== undefined && { limit }) }));
          }}
        />
      </Setting>
      <Setting label="参与定时任务" hint="关掉后，这台机器不去抢定时任务"><Switch aria-label="参与定时任务" checked={project.jobs} disabled={busy} onChange={(e) => { const jobs = e.currentTarget.checked; act(() => save({ ...project, jobs })); }} /></Setting>
      {issue === undefined ? (
        <>
          <Setting label="设置 Issue" hint={`全队共用的设置存在一张 Issue 里，没有它只能只读试跑。第一台机器点“新建”，会在 ${repo} 开一张 Issue，写进现在的开发流程`}>
            <Button disabled={busy || locked} onClick={() => act(() => api.createIssue(repo), "已新建设置 Issue")}>新建</Button>
          </Setting>
          <Setting label="已经有了" hint="填别的机器用的那张 Issue 的编号，开发流程会换成它里面的">
            <Row gap={8} wrap="nowrap">
              <TextInput aria-label="设置 Issue 的编号" w={100} placeholder="编号" value={number} onChange={(e) => setNumber(e.currentTarget.value)} />
              <Button variant="default" disabled={busy || locked || !Number.isInteger(chosen) || chosen <= 0} onClick={() => act(() => api.useIssue(repo, chosen))}>使用</Button>
            </Row>
          </Setting>
          {locked ? <Text size="xs" c="dimmed">开发流程改了还没保存，先保存或放弃，再选设置 Issue。</Text> : null}
        </>
      ) : (
        <Setting label="设置 Issue" hint="全队共用的设置存在这里，不要关闭或手动改它">
          <Row gap={8}>
            {mode === "on" ? null : <Button variant="subtle" color="gray" disabled={busy || locked} onClick={() => { const { issue: _old, ...rest } = project; act(() => save(rest)); }}>换一张</Button>}
            <Button variant="default" onClick={() => openUrl(`https://github.com/${repo}/issues/${issue}`)}>{`打开 #${issue}`}</Button>
          </Row>
        </Setting>
      )}
    </>
  );
}
