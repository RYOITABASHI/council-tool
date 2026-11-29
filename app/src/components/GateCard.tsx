import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import type { PacketEntry } from '../types';
import { useTheme } from './styles';

export function GateCard({ entry }: { entry: PacketEntry<'gate_decision'> }) {
  const { colors, ui } = useTheme();
  const { result, rationale, resolved_points, unresolved_points, next_round_scope } = entry.packet.body;
  const [expanded, setExpanded] = useState(false);
  const groups = [
    { label: '解消点', items: resolved_points },
    { label: '未解消点', items: unresolved_points },
    { label: '次ラウンド範囲', items: next_round_scope },
  ];

  const passed = result === 'pass';
  const hasDetails = !!rationale || groups.some(group => group.items.length > 0);
  const passage = <Text numberOfLines={1} style={[ui.muted, styles.systemLine]}>議長ゲートを通過しました</Text>;

  return (
    <>
      {passed && (hasDetails ? (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
          accessibilityHint={expanded ? 'ゲート判定の詳細を閉じる' : 'ゲート判定の詳細を開く'}
          onPress={() => setExpanded(value => !value)} hitSlop={6}>
          {passage}
        </Pressable>
      ) : passage)}
      {(!passed || expanded) && (
        <View style={[ui.card, ui.systemCard, styles.gate, { borderLeftColor: colors.accent }]}>
          {!passed && <Text accessibilityRole="header" style={ui.title}>議長ゲート：差し戻し</Text>}
          {!!rationale && <Text selectable style={ui.body}>{rationale}</Text>}
          {groups.filter(group => group.items.length > 0).map(({ label, items }) => (
            <View key={label}>
              <Text style={ui.label}>{label}</Text>
              {items.map((item, index) => <Text key={index} style={ui.body}>• {item}</Text>)}
            </View>
          ))}
        </View>
      )}
    </>
  );
}

const styles = StyleSheet.create({
  systemLine: { textAlign: 'center', fontSize: 12 },
  gate: { borderLeftWidth: 3 },
});
