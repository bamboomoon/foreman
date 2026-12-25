/** 只读试跑的结果：读到了什么，启用后会做什么 */
import { useRpc } from "@getpaseo/plugin/client";
import { ExternalLink, SettingsCard, SettingsSection } from "@getpaseo/plugin/client/ui";
import { Text } from "react-native";
import { COLUMNS } from "../shared/board.ts";
import { boardRpc } from "../shared/rpc.ts";
import type { ProjectEntry } from "../shared/settings.ts";
import { trialText, visible, whenText } from "../shared/format.ts";
import { ItemRow, Note, useColors, usePolled } from "./parts.tsx";

export function Trial({ project: { repo, jobs: joinJobs }, problem }: { project: ProjectEntry; problem: string | undefined }) {
  const colors = useColors();
  const read = useRpc(boardRpc);
  const { data, error } = usePolled(() => read({}), 5000);
  const now = Date.now();
  // 刚改成试跑时，后台还没读完，面板里可能还没有它
  const trial = data?.projects.find((p) => p.repo === repo)?.trial ?? {};
  const cards = visible(data?.cards ?? [], { repo, machine: "", allDone: false }, now).filter((c) => c.column !== "done");
  const jobs = joinJobs ? (data?.jobs ?? []).filter((j) => j.repo === repo && j.next !== undefined) : [];
  const failure = error ?? problem;
  const { text, tone } = trialText(failure ? { ...trial, error: failure } : trial, cards, now);
  return (
    <SettingsSection title="试跑结果">
      <Note tone={tone}>{text}</Note>
      {cards.length ? (
        <SettingsCard>
          {cards.map((c) => (
            <ItemRow
              key={c.ref} icon="CircleDot" active={c.plan !== undefined} name={`#${c.number} ${c.title}`} status={COLUMNS[c.column]}
              hint={c.plan ? `启用后会：${c.plan}` : [c.step, ...c.hints].join(" · ")}
            >
              <ExternalLink href={c.pr?.url ?? c.url}><Text style={{ color: colors.accent, fontSize: 13 }}>打开</Text></ExternalLink>
            </ItemRow>
          ))}
        </SettingsCard>
      ) : trial.readAt === undefined ? null : <Note>给 Issue 打上 auto:queued，就会出现在这里。</Note>}
      {jobs.length ? <Note>{`启用后会到点运行：${jobs.map((j) => `${j.name}（${whenText(j.next!, now)}）`).join("、")}`}</Note> : null}
      <Note>每 2 分钟重新读一次。要真正开始，把上面的“运行方式”改成“启用”。</Note>
    </SettingsSection>
  );
}
