import { StyleSheet, Text, View } from 'react-native';
import type { MeetingState } from '../types';
import { lineHeightFor, useTheme } from './styles';

const labels: Record<MeetingState, string> = {
  CREATED: '作成済み',
  OPEN: '進行中',
  BARRIER: '受付締切',
  GATE: '議長判定中',
  SYNTHESIZING: '統合中',
  AWAITING_APPROVAL: '承認待ち',
  APPROVED: '承認済み',
  REJECTED: '却下',
};

export function StateBanner({ state, canApprove = false }: { state: MeetingState; canApprove?: boolean }) {
  const { colors, ui } = useTheme();
  const awaiting = state === 'AWAITING_APPROVAL';
  const warning = awaiting || state === 'GATE' || state === 'BARRIER';
  const danger = state === 'REJECTED';
  // The chip is a View carrying the box style with a plain Text inside. With the
  // device font in use, shrink-wrapped text in row layouts loses its last glyph
  // (「承認待ち」 rendered as 「承認待」) while text laid out at a known width —
  // buttons, list headers — renders fully. So the box is sized from the label
  // length and the Text is given the box's full width, never a measured width.
  const backgroundColor = warning ? colors.amberBackground : danger ? colors.redBackground : colors.pale;
  const color = warning ? colors.amber : danger ? colors.red : colors.ink;
  const label = labels[state];
  return (
    <View style={[ui.wrap, styles.banner]}>
      <View style={[styles.chipBox, { backgroundColor, minWidth: 32 + label.length * 16 }]}>
        <Text style={[styles.chipText, { color }]}>{label}</Text>
      </View>
      {awaiting && !canApprove && <Text style={ui.muted}>承認待ち（この画面からは承認できません）</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  banner: { alignItems: 'center' },
  chipBox: { borderRadius: 12, paddingHorizontal: 8, paddingVertical: 2, alignItems: 'center' },
  chipText: { fontSize: 12, lineHeight: lineHeightFor(12), fontWeight: '700', width: '100%', textAlign: 'center' },
});
