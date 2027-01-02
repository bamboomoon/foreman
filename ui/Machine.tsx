/** 一个项目在这台电脑上怎么跑，以及设置 Issue */
import { Alert, Button, Group as Row, NumberInput, Select, Stack, Switch, Text, Textarea, TextInput } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconFileCode, IconFolder } from "@tabler/icons-react";
import { useEffect, useState } from "react";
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
  const [script, setScript] = useState(project.postCreateScript ?? "");
  const [scriptTimeout, setScriptTimeout] = useState<string | number>(project.postCreateTimeoutMinutes ?? "");
  useEffect(() => {
    setScript(project.postCreateScript ?? "");
    setScriptTimeout(project.postCreateTimeoutMinutes ?? "");
  }, [project.repo, project.postCreateScript, project.postCreateTimeoutMinutes]);
  const { settings, board } = state;
  const save = (next: ProjectEntry) => api.saveSettings({ ...settings, machine: { ...settings.machine, projects: settings.machine.projects.map((p) => (p.repo === repo ? next : p)) } });
  const act = (action: () => Promise<unknown>, done?: string) => void run(async () => { await action(); await reload(); }, done);
  const problem = state.problems.find((p) => p.repo === repo)?.message;
  const cards = board.cards.filter((c) => c.repo === repo);
  const trial = trialText({ ...board.projects.find((p) => p.repo === repo)?.trial, ...(problem !== undefined && { error: problem }) }, cards, Date.now());
  const chosen = Number(number.replace("#", "").trim());

  const parsedTimeout = typeof scriptTimeout === "number" ? scriptTimeout : parseInt(String(scriptTimeout).trim(), 10) || undefined;
  const scriptDirty = script !== (project.postCreateScript ?? "") || parsedTimeout !== project.postCreateTimeoutMinutes;
  const timeoutInvalid = String(scriptTimeout).trim() !== "" && (parsedTimeout === undefined || parsedTimeout <= 0);
  const changeDir = () =>
    void run(async () => {
      const dir = await api.pickFolder();
      if (!dir || dir === project.dir) return;
      await api.setProjectDir(repo, dir);
      await reload();
      notifications.show({ message: "已更新代码目录", color: "teal" });
    });
  const pickScript = () =>
    void run(async () => {
      const command = await api.pickScript(repo);
      if (command) setScript(command);
    });
  const saveScript = () => {
    const trimmed = script.trim();
    const { postCreateScript: _s, postCreateTimeoutMinutes: _t, ...rest } = project;
    act(
      () => save({
        ...rest,
        ...(trimmed !== "" && { postCreateScript: script }),
        ...(parsedTimeout !== undefined && { postCreateTimeoutMinutes: parsedTimeout }),
      }),
      "已保存工作树创建后脚本",
    );
  };

  return (
    <Stack gap={16}>
      {mode === "dry" ? <Alert radius="md" color={trial.tone === "danger" ? "red" : "blue"}>{trial.text}</Alert> : problem ? <Alert radius="md" color="red">{problem}</Alert> : null}

      <Panel title="本机运行">
        <Setting label="代码目录" sub={project.dir}>
          <Button size="xs" variant="default" leftSection={<IconFolder size={14} />} disabled={busy} onClick={changeDir}>
            更换目录
          </Button>
        </Setting>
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

      <Panel
        title="Worktree 创建后脚本"
        hint="仅保存在本机，支持从项目目录选择脚本文件或手动录入命令；每次新建 worktree（任务单、定时任务、Bug 分诊）成功后在 worktree 根目录执行，执行失败或超时只记日志，不影响主流程。"
        action={
          <Row gap={8} wrap="nowrap">
            <Button size="xs" variant="default" leftSection={<IconFileCode size={14} />} disabled={busy} onClick={pickScript}>
              选择脚本
            </Button>
            {scriptDirty ? (
              <Button
                size="xs"
                variant="subtle"
                color="gray"
                disabled={busy}
                onClick={() => {
                  setScript(project.postCreateScript ?? "");
                  setScriptTimeout(project.postCreateTimeoutMinutes ?? "");
                }}
              >
                还原
              </Button>
            ) : null}
            <Button size="xs" disabled={!scriptDirty || timeoutInvalid} loading={busy} onClick={saveScript}>
              保存脚本
            </Button>
          </Row>
        }
        padded
      >
        <Stack gap={10}>
          <Textarea
            aria-label="Worktree 创建后执行脚本"
            placeholder={'留空表示不执行，例如：\ncp "$FOREMAN_REPO_DIR/.env" .env\nnpm ci'}
            autosize
            minRows={3}
            maxRows={8}
            disabled={busy}
            styles={{ input: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace", fontSize: 12 } }}
            value={script}
            onChange={(e) => setScript(e.currentTarget.value)}
          />
          <Text size="xs" c="dimmed" lh={1.5}>
            在新建的 worktree 目录中执行，可用环境变量：<code>FOREMAN_WORKTREE_DIR</code>、<code>FOREMAN_REPO_DIR</code>、<code>FOREMAN_BRANCH</code>、<code>FOREMAN_REPO</code>、<code>FOREMAN_REF</code>。建议只生成 <code>.gitignore</code> 忽略的文件，避免留下未提交改动。
          </Text>
          <Row gap={8} wrap="nowrap" align="center">
            <Text size="xs" c="dimmed">脚本超时</Text>
            <NumberInput
              aria-label="Worktree 脚本超时"
              size="xs"
              w={104}
              min={1}
              allowDecimal={false}
              placeholder="默认 5"
              suffix=" 分钟"
              disabled={busy}
              error={timeoutInvalid ? "要大于 0" : undefined}
              value={scriptTimeout}
              onChange={(v) => setScriptTimeout(v)}
            />
          </Row>
        </Stack>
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
