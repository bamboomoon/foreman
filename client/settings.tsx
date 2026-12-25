import { usePaseo, useRpc, useSettings, type PluginSurfaceProps, type SettingsState } from "@getpaseo/plugin/client";
import { ScrollView, SettingsAction, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { machineSettings, initTeamRpc, inspectRpc, statusRpc } from "../shared/rpc.ts";
import { firstError, machineSchema, type Machine, type ProjectEntry } from "../shared/settings.ts";
import { ProvidersContext, useProviders } from "./agent.tsx";
import { Button, ItemRow, Note, NumberField, TextField, ThemeContext, useLoad, usePolled, useTask } from "./parts.tsx";
import { MODES, ProjectPage } from "./project.tsx";

type Ready = Extract<SettingsState<typeof machineSchema>, { status: "ready" }>;

export function SettingsScreen({ theme }: PluginSurfaceProps) {
  const settings = useSettings(machineSettings);
  return (
    <ThemeContext value={theme.colors}>
      <ScrollView contentContainerStyle={{ gap: 24 }}>
        {settings.status === "ready" ? <Main settings={settings} /> : settings.status === "loading" ? <Note>正在读设置…</Note> : (
          <SettingsCard>
            <SettingsAction label="读不出本机设置" error={settings.error} actionLabel="重新加载" onPress={() => void settings.reload()} />
          </SettingsCard>
        )}
      </ScrollView>
    </ThemeContext>
  );
}

function Main({ settings }: { settings: Ready }) {
  const machine = settings.values;
  const [open, setOpen] = useState<string>();
  const providers = useProviders();
  const readStatus = useRpc(statusRpc);
  const { data: status } = usePolled(() => readStatus({}), 5000);

  const save = async (change: Partial<Machine>) => {
    const checked = machineSchema.safeParse({ ...machine, ...change });
    if (!checked.success) throw new Error(firstError(checked.error).message);
    if (!(await settings.save(checked.data, settings.revision))) throw new Error("没保存成功，设置可能刚被改过，重新打开这一页再试");
  };
  const problemOf = (repo: string) => status?.problems.find((p) => p.repo === repo)?.message;

  const project = machine.projects.find((p) => p.repo === open);
  if (project) {
    return (
      <ProvidersContext value={providers.data}>
        <ProjectPage
          key={project.repo} project={project} problem={problemOf(project.repo)} back={() => setOpen(undefined)}
          save={(next) => save({ projects: machine.projects.map((p) => (p.repo === next.repo ? next : p)) })}
        />
        {providers.error ? <Note tone="danger">{`读不到本机的模型：${providers.error}`}</Note> : null}
      </ProvidersContext>
    );
  }
  return (
    <>
      <MachineSection machine={machine} hostname={status?.machine} save={save} />
      <SettingsSection title="项目">
        {machine.projects.length ? (
          <SettingsCard>
            {machine.projects.map((p) => (
              <ProjectRow
                key={p.repo} project={p} problem={problemOf(p.repo)} open={() => setOpen(p.repo)}
                remove={() => save({ projects: machine.projects.filter((other) => other.repo !== p.repo) })}
                hint={[p.issue === undefined ? "还没有设置 Issue" : `设置 Issue #${p.issue}`, ...(p.limit === undefined ? [] : [`最多 ${p.limit} 张单`])].join(" · ")}
              />
            ))}
          </SettingsCard>
        ) : <Note>还没有项目，在下面添加。</Note>}
      </SettingsSection>
      <AddProject
        machine={machine}
        add={async (repo, dir) => {
          await save({ projects: [...machine.projects, { repo, dir, mode: "off", jobs: true }] });
          setOpen(repo);
        }}
      />
      <SettingsSection title="最近记录">
        <Note>{status?.log.length ? status.log.slice(0, 30).map((l) => `${new Date(l.at).toLocaleTimeString("zh-CN", { hour12: false })}　${l.message}`).join("\n") : "还没有记录。"}</Note>
      </SettingsSection>
    </>
  );
}

function ProjectRow({ project, problem, hint, open, remove }: { project: ProjectEntry; problem: string | undefined; hint: string; open(): void; remove(): Promise<void> }) {
  const task = useTask();
  const [removing, setRemoving] = useState(false);
  const { repo, mode } = project;
  return (
    <ItemRow
      icon="FolderGit2" active={mode === "on"} name={repo} status={MODES.find((m) => m.value === mode)!.label} error={task.error ?? problem}
      hint={removing ? "这台机器不再管它，标签、PR、代码和团队设置都留着。做到一半的单会停在那里，想让别的机器接着做，先在任务面板上点“换机器”" : hint}
    >
      {removing ? (
        <>
          <Button label="确定移除" accessibilityLabel={`确定移除${repo}`} disabled={task.busy} onPress={() => void task.run(remove)} />
          <Button label="取消" disabled={task.busy} onPress={() => setRemoving(false)} />
        </>
      ) : (
        <>
          <Button label="移除" accessibilityLabel={`移除${repo}`} onPress={() => setRemoving(true)} />
          <Button label="设置" accessibilityLabel={`设置${repo}`} onPress={open} />
        </>
      )}
    </ItemRow>
  );
}

function MachineSection({ machine, hostname, save }: { machine: Machine; hostname: string | undefined; save(change: Partial<Machine>): Promise<void> }) {
  const task = useTask();
  const [name, setName] = useState(machine.name);
  const [total, setTotal] = useState(machine.total ?? undefined);
  const changed = name !== machine.name || !Object.is(total, machine.total ?? undefined);
  const submit = () => task.run(async () => {
    if (total !== undefined && !(Number.isInteger(total) && total > 0)) throw new Error("上限要填大于 0 的整数，或者空着");
    await save({ name: name.trim(), total: total ?? null });
    setName(name.trim());
  });
  return (
    <SettingsSection title="本机">
      <SettingsCard>
        <SettingsSwitch label="暂停这台机器" hint="不开始新单，也不开新会话；正在跑的会话照常跑完" value={machine.paused} disabled={task.busy} onValueChange={(paused) => void task.run(() => save({ paused }))} />
        <NumberField label="同时最多几张单" hint="所有项目加起来；空着表示不限，这时每个项目都要设上限" value={total} onChange={setTotal} />
        <TextField label="机器名" hint="写在认领评论里" value={name} onChange={setName} {...(hostname && { placeholder: hostname })} />
        {changed ? <SettingsAction label="有修改没保存" actionLabel="保存" disabled={task.busy} onPress={() => void submit()} /> : null}
      </SettingsCard>
      {task.error ? <Note tone="danger">{task.error}</Note> : null}
    </SettingsSection>
  );
}

function AddProject({ machine, add }: { machine: Machine; add(repo: string, dir: string): Promise<void> }) {
  const paseo = usePaseo();
  const inspect = useRpc(inspectRpc);
  const initTeam = useRpc(initTeamRpc);
  const task = useTask();
  const [dir, setDir] = useState("");
  const known = useLoad("projects", async () => (await paseo.projects.list()).projects.map((p) => ({ label: p.projectDisplayName, value: p.projectRootPath })));
  const options = (known.data ?? []).filter((o) => !machine.projects.some((p) => p.dir === o.value));
  const submit = () => task.run(async () => {
    const { repo, trunk, problems } = await inspect({ dir: dir.trim() });
    if (!repo || !trunk) throw new Error(problems.join("；"));
    await initTeam({ repo, trunk });
    await add(repo, dir.trim());
  });
  return (
    <SettingsSection title="添加项目">
      <SettingsCard>
        <SettingsSelect label="从 Paseo 里选" value={options.some((o) => o.value === dir) ? dir : ""} options={[{ label: "选择…", value: "" }, ...options]} onValueChange={setDir} />
        <TextField label="或者填代码目录" hint="要先克隆到本机，仓库从 origin 识别" placeholder="/Users/…/项目" width={320} value={dir} onChange={setDir} onSubmit={() => void submit()} />
        <SettingsAction label="加进来以后默认停用，设置好再启用" actionLabel={task.busy ? "正在检查…" : "添加"} disabled={task.busy || !dir.trim()} onPress={() => void submit()} />
      </SettingsCard>
      {task.error ? <Note tone="danger">{task.error}</Note> : null}
    </SettingsSection>
  );
}
