/** 一个项目的任务：开发流程和定时任务。列表里直接暂停，点进去改设置。 */
import { useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { BLANK_TEMPLATE, JOB_TEMPLATES, scheduleText } from "../shared/jobs.ts";
import { readTeamRpc, saveTeamRpc } from "../shared/rpc.ts";
import type { Job, Team } from "../shared/settings.ts";
import { FlowForm } from "./flow.tsx";
import { agentText } from "../shared/format.ts";
import { JobForm } from "./job.tsx";
import { Button, ItemRow, Note, Row, useLoad, useTask, type Commit } from "./parts.tsx";

interface Props {
  repo: string;
  issue: number | undefined;
  /** 只在任务列表这一页显示，进到某个任务里就不显示 */
  header: React.ReactNode;
  footer: React.ReactNode;
}

export function TeamSettings({ repo, issue, header, footer }: Props) {
  const where = { repo, ...(issue !== undefined && { issue }) };
  const read = useRpc(readTeamRpc);
  const state = useLoad(`${repo}#${issue}`, () => read(where));
  if (state.data?.status === "ready") {
    return <Tasks key={state.data.revision} where={where} loaded={state.data.values} first={state.data.revision} reload={state.reload} header={header} footer={footer} />;
  }
  return (
    <>
      {header}
      {state.loading ? <Note>正在读任务…</Note> : (
        <SettingsSection title="任务">
          <SettingsCard>
            <SettingsAction label="读不出团队设置" error={state.error ?? (state.data?.status === "invalid" ? state.data.error : null)} actionLabel="重新加载" onPress={state.reload} />
          </SettingsCard>
        </SettingsSection>
      )}
      {footer}
    </>
  );
}

type Page = { at: "list" } | { at: "flow" } | { at: "job"; job: Job; isNew: boolean };

function Tasks({ where, loaded, first, reload, header, footer }: Omit<Props, "repo" | "issue"> & { where: { repo: string; issue?: number }; loaded: Team; first: string; reload(): void }) {
  const toast = useToast();
  const send = useRpc(saveTeamRpc);
  const task = useTask();
  const [{ team, revision }, setSaved] = useState({ team: loaded, revision: first });
  const [page, setPage] = useState<Page>({ at: "list" });
  const [conflict, setConflict] = useState(false);

  const commit: Commit = async (values) => {
    const result = await send({ ...where, revision, values });
    setConflict(result.status === "conflict");
    if (result.status === "conflict") return undefined;
    setSaved({ team: result.values, revision: result.revision });
    toast.show("已保存", { variant: "success" });
    return result.values;
  };
  const toggle = (values: Team) => void task.run(async () => void (await commit(values)));
  const add = (template: typeof BLANK_TEMPLATE) => {
    let id = template.id;
    for (let n = 2; team.jobs.some((j) => j.id === id); n++) id = `${template.id}-${n}`;
    const { model, thinking, mode } = team.dev;
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    setPage({ at: "job", isNew: true, job: { ...template, id, enabled: false, timezone, model, ...(thinking && { thinking }), ...(mode && { mode }), timeoutMinutes: 60, since: 0 } });
  };

  const warning = conflict ? (
    <Row>
      <Note tone="danger">别人刚改过这份设置，没有保存。重新加载会丢掉你这次的修改。</Note>
      <Button label="重新加载" onPress={reload} />
    </Row>
  ) : null;
  const back = { back: () => setPage({ at: "list" }), backLabel: where.repo };
  if (page.at === "flow") return <>{warning}<FlowForm saved={team} commit={commit} {...back} /></>;
  if (page.at === "job") return <>{warning}<JobForm team={team} job={page.job} isNew={page.isNew} commit={commit} {...back} /></>;
  const { dev, reviewers, rework } = team;
  return (
    <>
      {header}
      {warning}
      <SettingsSection title="任务">
        <SettingsCard>
          <TaskRow
            icon="GitPullRequest" name="开发流程" enabled={!team.paused} busy={task.busy}
            hint={["Issue 打标签就开始", agentText(dev), reviewers.length ? `${reviewers.length} 个审核者` : "不审核", rework.enabled ? `最多返工 ${rework.rows.length} 次` : "不自动修改"].join(" · ")}
            onToggle={() => toggle({ ...team, paused: !team.paused })} onOpen={() => setPage({ at: "flow" })}
          />
          {team.jobs.map((job) => (
            <TaskRow
              key={job.id} icon="CalendarClock" name={job.name} enabled={job.enabled} busy={task.busy} hint={[scheduleText(job), agentText(job), job.issue === undefined ? "还没有记录 Issue" : `记录在 #${job.issue}`].join(" · ")}
              onToggle={() => toggle({ ...team, jobs: team.jobs.map((j) => (j.id === job.id ? { ...j, enabled: !j.enabled } : j)) })}
              onOpen={() => setPage({ at: "job", job, isNew: false })}
            />
          ))}
        </SettingsCard>
        {task.error ? <Note tone="danger">{`没保存成功：${task.error}`}</Note> : null}
        <Row>
          <Note>添加定时任务：</Note>
          {[...JOB_TEMPLATES, { ...BLANK_TEMPLATE }].map((t) => <Button key={t.id} label={t.id === BLANK_TEMPLATE.id ? "空白" : t.name} onPress={() => add(t)} />)}
        </Row>
        <Note>{`每个定时任务有一张记录 Issue，写着最近几次的结果。${where.issue === undefined ? "等你在下面新建设置 Issue 时，程序会一起建好。" : "添加任务时程序自动建好，不用自己建。"}任务发现的问题会另外开 Issue。`}</Note>
        <Note>暂停和设置对全队的机器生效。暂停后不开始新的，正在跑的会话照常跑完。</Note>
      </SettingsSection>
      {footer}
    </>
  );
}

function TaskRow({ icon, name, hint, enabled, busy, onToggle, onOpen }: { icon: string; name: string; hint: string; enabled: boolean; busy: boolean; onToggle(): void; onOpen(): void }) {
  return (
    <ItemRow icon={icon} active={enabled} name={name} status={enabled ? "启用中" : "已暂停"} hint={hint}>
      <Button label={enabled ? "暂停" : "启用"} accessibilityLabel={`${enabled ? "暂停" : "启用"}${name}`} disabled={busy} onPress={onToggle} />
      <Button label="设置" accessibilityLabel={`设置${name}`} onPress={onOpen} />
    </ItemRow>
  );
}
