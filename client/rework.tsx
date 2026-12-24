/** 审核每不过一次怎么改：一整块，平时收起，只看一句概括 */
import { Icon, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import type { Team } from "../shared/settings.ts";
import { AgentPicker } from "./agent.tsx";
import { rowsText } from "./format.ts";
import { Button, Note, Row, useColors } from "./parts.tsx";

type ReworkRow = Team["rework"]["rows"][number];

export function ReworkRows({ rows, onChange, agent, errors }: { rows: ReworkRow[]; onChange(rows: ReworkRow[]): void; agent: Extract<ReworkRow, { session: "new" }>["agent"]; errors: Map<string, string> }) {
  const colors = useColors();
  const [unfolded, setUnfolded] = useState(false);
  // 里面有填错的地方时不让收起，免得找不到
  const wrong = [...errors.keys()].some((key) => key.startsWith("rework.rows"));
  const open = unfolded || wrong;
  const replace = (at: number, row: ReworkRow) => onChange(rows.map((r, i) => (i === at ? row : r)));
  const swap = (a: number, b: number) => onChange(rows.map((r, i) => (i === a ? rows[b]! : i === b ? rows[a]! : r)));
  const error = errors.get("rework.rows");
  return (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 }}>
      <Pressable
        accessibilityRole="button" accessibilityLabel={`${open ? "收起" : "展开"}审核不过时怎么改`} accessibilityState={{ expanded: open, disabled: wrong }} disabled={wrong} onPress={() => setUnfolded(!open)}
        style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingHorizontal: 16 }}
      >
        <View style={{ flex: 1, gap: 2 }}>
          <Text style={{ color: colors.foreground, fontSize: 14 }}>审核不过时怎么改</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>{open ? "审核每不过一次用下面一行，用完还不过就算失败" : rowsText(rows)}</Text>
        </View>
        <Icon name={open ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
      </Pressable>
      {open ? (
        <View style={{ gap: 8, paddingHorizontal: 12, paddingBottom: 12 }}>
          {error ? <Note tone="danger">{error}</Note> : null}
          {rows.map((row, i) => (
            <View key={i} style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface0 }}>
              <View style={{ flexDirection: "row", alignItems: "center", paddingRight: 12 }}>
                <View style={{ flex: 1 }}>
                  <SettingsSelect
                    label={`第 ${i + 1} 次不过`} value={row.session}
                    options={[{ label: "回原会话改", value: "original" }, { label: "开新会话改", value: "new" }]}
                    onValueChange={(session) => { if (session !== row.session) replace(i, session === "original" ? { session } : { session, agent }); }}
                  />
                </View>
                <IconButton icon="ArrowUp" label={`第 ${i + 1} 次上移`} disabled={i === 0} onPress={() => swap(i, i - 1)} />
                <IconButton icon="ArrowDown" label={`第 ${i + 1} 次下移`} disabled={i === rows.length - 1} onPress={() => swap(i, i + 1)} />
                <IconButton icon="Trash2" label={`删除第 ${i + 1} 次`} disabled={rows.length === 1} onPress={() => onChange(rows.filter((_, at) => at !== i))} />
              </View>
              {row.session === "new" ? <AgentPicker value={row.agent} onChange={(to) => replace(i, { session: "new", agent: to })} errorOf={(field) => errors.get(`rework.rows.${i}.agent.${field}`)} /> : null}
            </View>
          ))}
          <Row><Button label="添加一行" onPress={() => onChange([...rows, { session: "original" }])} /></Row>
        </View>
      ) : null}
    </View>
  );
}

function IconButton({ icon, label, disabled, onPress }: { icon: string; label: string; disabled: boolean; onPress(): void }) {
  const colors = useColors();
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ disabled }} disabled={disabled} onPress={onPress} style={({ pressed }) => ({ padding: 8, borderRadius: 6, opacity: disabled ? 0.3 : 1, backgroundColor: pressed ? colors.surface2 : "transparent" })}>
      <Icon name={icon} size={16} color={colors.foregroundMuted} />
    </Pressable>
  );
}
