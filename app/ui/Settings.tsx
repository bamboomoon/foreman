/** 本机设置，只管这台电脑。除了外观，现在只改内存里的示例。 */
import { ActionIcon, Badge, Button, Group as Row, Modal, NumberInput, ScrollArea, SegmentedControl, Select, Switch, Text, TextInput, Title, Tooltip, useMantineColorScheme } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { IconPlus, IconTrash } from "@tabler/icons-react";
import { useState } from "react";
import { Setting } from "./parts.tsx";

type Mode = "on" | "dry" | "off";
interface Project { repo: string; dir: string; mode: Mode; limit?: number }
const MODES = [{ value: "on", label: "启用" }, { value: "dry", label: "只读试跑" }, { value: "off", label: "停用" }];
const TOOLS = { alma: "Alma", paseo: "Paseo" };
const demo = (message: string) => notifications.show({ message: `${message}（示例，没有真的执行）` });

export function Settings({ openProject }: { openProject(repo: string): void }) {
  const { colorScheme, setColorScheme } = useMantineColorScheme();
  const [tool, setTool] = useState<keyof typeof TOOLS>("alma");
  const [total, setTotal] = useState<number | undefined>(2);
  const [name, setName] = useState("");
  const [login, setLogin] = useState(true);
  const [notify, setNotify] = useState(true);
  const [projects, setProjects] = useState<Project[]>([
    { repo: "web", dir: "~/code/web", mode: "on" },
    { repo: "api", dir: "~/code/api", mode: "on", limit: 1 },
    { repo: "docs", dir: "~/code/docs", mode: "dry" },
  ]);
  const [removing, setRemoving] = useState<string>();
  const change = (repo: string, next: Partial<Project>) => setProjects(projects.map((p) => (p.repo === repo ? { ...p, ...next } : p)));
  return (
    <main className="page">
      <div className="drag" style={{ height: 16 }} />
      <div style={{ padding: "0 32px 16px", borderBottom: "1px solid var(--line)" }}>
        <Title order={2} fz={22}>设置</Title>
        <Text size="sm" c="dimmed">只管这台电脑。开发流程是全队共用的，在左边点项目去改。</Text>
      </div>
      <ScrollArea flex={1}>
        <div style={{ maxWidth: 784, padding: "8px 32px 40px" }}>
          <Section title="编程工具" />
          <Setting label="会话开在哪里" hint="换了以后只影响新认领的单，做到一半的单仍用原来的工具">
            <Row gap={10}>
              <Badge variant="light" color="teal">已连接</Badge>
              <Select aria-label="会话开在哪里" w={140} data={Object.entries(TOOLS).map(([value, label]) => ({ value, label }))} value={tool} allowDeselect={false} onChange={(v) => setTool((v ?? tool) as keyof typeof TOOLS)} />
            </Row>
          </Setting>
          <Setting label="同时最多做几张单" hint="所有项目加起来。空着表示不限，这时每个项目都要设上限">
            <NumberInput aria-label="同时最多做几张单" w={140} min={1} allowDecimal={false} placeholder="不限" value={total ?? ""} onChange={(v) => setTotal(Number(v) || undefined)} />
          </Setting>
          <Setting label="机器名" hint="写在认领评论里。公开仓库里别人也看得到"><TextInput aria-label="机器名" w={220} placeholder="不填就用电脑名" value={name} onChange={(e) => setName(e.currentTarget.value)} /></Setting>

          <Section title="项目"><Button size="xs" variant="light" leftSection={<IconPlus size={14} />} onClick={() => demo("选择代码目录")}>添加项目</Button></Section>
          {projects.map((p) => (
            <Setting key={p.repo} label={p.repo} hint={p.dir}>
              <Row gap={8} wrap="nowrap">
                <NumberInput aria-label={`${p.repo} 同时最多几张单`} w={120} min={1} allowDecimal={false} placeholder="张数不限" prefix="最多 " suffix=" 张" value={p.limit ?? ""} onChange={(v) => { const { limit: _old, ...rest } = p; setProjects(projects.map((q) => (q.repo === p.repo ? { ...rest, ...(Number(v) && { limit: Number(v) }) } : q))); }} />
                <Select aria-label={`${p.repo} 的运行方式`} w={120} data={MODES} value={p.mode} allowDeselect={false} onChange={(v) => change(p.repo, { mode: (v ?? p.mode) as Mode })} />
                <Button variant="default" onClick={() => openProject(p.repo)}>开发流程</Button>
                <Tooltip label="移除"><ActionIcon variant="subtle" color="gray" aria-label={`移除 ${p.repo}`} onClick={() => setRemoving(p.repo)}><IconTrash size={16} /></ActionIcon></Tooltip>
              </Row>
            </Setting>
          ))}
          {projects.length ? null : <Text size="sm" c="dimmed" py={16}>还没有项目，点“添加项目”选一个本地代码目录。</Text>}

          <Section title="这个软件" />
          <Setting label="外观"><SegmentedControl aria-label="外观" value={colorScheme} onChange={(v) => setColorScheme(v as typeof colorScheme)} data={[{ value: "auto", label: "跟随系统" }, { value: "light", label: "浅色" }, { value: "dark", label: "深色" }]} /></Setting>
          <Setting label="登录电脑时启动" hint="没有运行时，这台电脑不会接单"><Switch aria-label="登录电脑时启动" checked={login} onChange={(e) => setLogin(e.currentTarget.checked)} /></Setting>
          <Setting label="有单子等我处理时通知"><Switch aria-label="有单子等我处理时通知" checked={notify} onChange={(e) => setNotify(e.currentTarget.checked)} /></Setting>
        </div>
      </ScrollArea>
      <Modal opened={removing !== undefined} onClose={() => setRemoving(undefined)} title={`移除 ${removing ?? ""}`} centered size="sm">
        <Text size="sm">这台电脑不再管它，标签、PR、代码和团队设置都留着。做到一半的单会停在那里，想让别的机器接着做，先点“换一台机器做”。</Text>
        <Row justify="flex-end" mt="lg">
          <Button variant="default" onClick={() => setRemoving(undefined)}>取消</Button>
          <Button color="red" onClick={() => { setProjects(projects.filter((p) => p.repo !== removing)); setRemoving(undefined); }}>移除</Button>
        </Row>
      </Modal>
    </main>
  );
}

const Section = ({ title, children }: { title: string; children?: React.ReactNode }) => (
  <Row justify="space-between" pt={24} pb={6} mih={60} align="flex-end"><Text component="h3" fw={650} m={0}>{title}</Text>{children}</Row>
);
