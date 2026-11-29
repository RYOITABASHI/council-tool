import { Pressable, StyleSheet, Text } from 'react-native';
import type { PacketEntry } from '../types';
import { statementLead } from './statementLead';
import { useTheme } from './styles';

export function SynthesisCard({ entry, onPress }: { entry: PacketEntry<'synthesis'>; onPress: () => void }) {
  const { colors, ui } = useTheme();
  const body = entry.packet.body;
  const summary = statementLead(body.recommendation?.trim() || body.reception_summary).text;

  return (
    <Pressable accessibilityRole="button" accessibilityHint="統合結果の詳細を開く" onPress={onPress}
      style={({ pressed }) => [styles.pinned, { backgroundColor: pressed ? colors.pressed : colors.pale }]}>
      <Text style={[ui.label, { color: colors.accentText }]}>固定済みの統合結果 ›</Text>
      {!!summary && <Text numberOfLines={1} style={ui.muted}>{summary}</Text>}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  pinned: { paddingHorizontal: 12, paddingVertical: 6, minHeight: 44, justifyContent: 'center', borderRadius: 8 },
});
