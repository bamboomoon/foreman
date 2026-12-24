/** 一个项目：先是全队共用的任务，再是本机设置，改了就存 */
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, Icon, SettingsAction, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { createIssueRpc, inspectRpc, readTeamRpc } from "../shared/rpc.ts";
import type { ProjectEntry } from "../shared/settings.ts";
import { Button, Note, NumberField, PageTitle, Row, TextField, useColors, useTask } from "./parts.tsx";
import { TeamSettings } from "./team.tsx";
import { Trial } from "./trial.tsx";

export const MODES: { label: string; value: ProjectEntry["mode"] }[] = [
  { label: "停用", value: "off" },
  { label: "只读试跑", value: "dry" },
  { label: "启用", value: "on" },
];

/** 项目在哪：远程地址、代码目录 */
const Place = ({ icon, children }: { icon: string; children: React.ReactNode }) => (
  <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
    <Icon name={icon} size={14} color={useColors().foregroundMuted} />
    <View style={{ flexShrink: 1 }}>{children}</View>
  </View>
);

export function ProjectPage({ project, problem, save, back }: {
  project: ProjectEntry;
  problem: string | undefined;
  /** 失败时抛出原因 */
  save(next: ProjectEntry): Promise<void>;
  back(): void;
}) {
  const { repo, dir, issue, mode } = project;
  const url = `https://github.com/${repo}`;
  const colors = useColors();
  const toast = useToast();
  const inspect = useRpc(inspectRpc);
  const createIssue = useRpc(createIssueRpc);
  const readTeam = useRpc(readTeamRpc);
  const task = useTask();
  const [limit, setLimit] = useState(project.limit);
  const [number, setNumber] = useState("");

  const setMode = (next: ProjectEntry["mode"]) => task.run(async () => {
    if (next === "on") {
      if (issue === undefined) throw new Error("启用前要先有设置 Issue");
      const team = await readTeam({ repo, issue });
      const { problems } = await inspect({ dir, repo, issue, ...(team.status === "ready" && { trunk: team.values.trunk }) });
      if (problems.length) throw new Error(`检查没通过，没有启用：${problems.join("；")}`);
    }
    await save({ ...project, mode: next });
  });
  const useIssue = () => task.run(async () => {
    const chosen = Number(number.replace("#", ""));
    if (!Number.isInteger(chosen) || chosen <= 0) throw new Error("要填 Issue 编号");
    const { problems } = await inspect({ dir, repo, issue: chosen });
    if (problems.length) throw new Error(problems.join("；"));
    await save({ ...project, issue: chosen });
    setNumber("");
  });
  const newIssue = () => task.run(async () => {
    const created = await createIssue({ repo });
    await save({ ...project, issue: created.issue });
    toast.show(`已新建设置 Issue #${created.issue}`, { variant: "success" });
  });
  const saveLimit = () => task.run(async () => {
    if (limit !== undefined && !(Number.isInteger(limit) && limit > 0)) throw new Error("项目上限要填大于 0 的整数，或者空着");
    const { limit: _old, ...rest } = project;
    await save({ ...rest, ...(limit !== undefined && { limit }) });
  });

  const header = (
    <>
      <PageTitle title={repo} back={back} backLabel="项目列表" />
      <View style={{ gap: 8 }}>
        <Place icon="Link"><ExternalLink href={url}><Text style={{ color: colors.accent, fontSize: 13 }}>{url}</Text></ExternalLink></Place>
        <Place icon="Folder"><Note>{dir}</Note></Place>
      </View>
      {problem ? <Note tone="danger">{problem}</Note> : null}
    </>
  );
  const footer = (
    <>
      <SettingsSection title="本机">
        <SettingsCard>
          <SettingsSelect label="运行方式" hint="只读试跑：读一遍，在下面列出启用后会做什么，什么都不改" value={mode} options={MODES} onValueChange={(m) => void setMode(m)} disabled={task.busy} />
          <NumberField label="同时最多几张单" hint="空着表示只受本机合计上限限制" value={limit} onChange={setLimit} />
          {Object.is(limit, project.limit) ? null : <SettingsAction label="上限改了，还没保存" actionLabel="保存" disabled={task.busy} onPress={() => void saveLimit()} />}
          <SettingsSwitch label="参与定时任务" hint="关掉后，这台机器不去抢定时任务" value={project.jobs} onValueChange={(jobs) => void task.run(() => save({ ...project, jobs }))} disabled={task.busy} />
        </SettingsCard>
        {task.error ? <Note tone="danger">{task.error}</Note> : null}
        {task.busy ? <Note>正在处理…</Note> : null}
      </SettingsSection>
      {mode === "dry" ? <Trial project={project} problem={problem} /> : null}
      <SettingsSection title="设置 Issue">
        {issue === undefined ? (
          <>
            <Note>团队设置存在一张 Issue 里，各台机器都读它。第一台机器点“新建”，别的机器填同一个编号。没有它只能只读试跑。</Note>
            <SettingsCard>
              <SettingsAction label="还没有" hint={`在 ${repo} 开一张 Issue，写进现在的任务设置`} actionLabel="新建" disabled={task.busy} onPress={() => void newIssue()} />
              <TextField label="已经有了" placeholder="编号" width={100} value={number} onChange={setNumber} onSubmit={() => void useIssue()} />
              {number.trim() ? <SettingsAction label={`用 #${number.replace("#", "").trim()}`} hint="任务设置会换成它里面的" actionLabel="使用" disabled={task.busy} onPress={() => void useIssue()} /> : null}
            </SettingsCard>
          </>
        ) : (
          <Row>
            <ExternalLink href={`${url}/issues/${issue}`}><Text style={{ color: colors.accent, fontSize: 14 }}>{`#${issue}`}</Text></ExternalLink>
            {mode === "on" ? null : (
              <Button
                label="换一张" disabled={task.busy}
                onPress={() => void task.run(async () => {
                  const { issue: _old, ...rest } = project;
                  await save(rest);
                })}
              />
            )}
          </Row>
        )}
      </SettingsSection>
    </>
  );
  return <TeamSettings repo={repo} issue={issue} header={header} footer={footer} />;
}
