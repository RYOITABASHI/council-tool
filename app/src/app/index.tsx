import { router, useFocusEffect } from 'expo-router';
import { useCallback, useState } from 'react';
import {
  ActivityIndicator, Pressable, RefreshControl, SectionList, StyleSheet, Text, View,
} from 'react-native';
import { FacadeError, facadeErrorMessages, fetchMeeting, fetchMeetings } from '../api';
import type { FacadeErrorKind } from '../api';
import { ChatHeader, HeaderIcon } from '../components/ChatHeader';
import { SeatAvatar, SeatRosterProvider } from '../components/SeatAvatar';
import type { RosterSeat } from '../components/SeatAvatar';
import { statementLead } from '../components/statementLead';
import { formatTime, lineHeightFor, useTheme } from '../components/styles';
import { loadFixtureMeeting, loadFixtureMeetings } from '../fixtures';
import { pairIfUnconfigured } from '../pairing';
import { getMeetingSeenTimes, loadSettings } from '../storage';
import { isPacketKind } from '../types';
import type { MeetingData, MeetingState, MeetingSummary } from '../types';
import { navigationGate } from '../navigationGate';

type Group = 'awaiting' | 'active' | 'done';
const groupTitles: Record<Group, string> = { awaiting: '承認待ち', active: '進行中', done: '完了' };
function groupOf(state: MeetingState): Group {
  if (state === 'AWAITING_APPROVAL') return 'awaiting';
  if (state === 'APPROVED' || state === 'REJECTED') return 'done';
  return 'active';
}

function meetingDate(value: string): string {
  const time = formatTime(value);
  if (!time) return '';
  const date = new Date(value);
  const today = new Date();
  if (date.toDateString() === today.toDateString()) return time;
  today.setDate(today.getDate() - 1);
  if (date.toDateString() === today.toDateString()) return '昨日';
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

function timeOf(value: string): number {
  const time = new Date(value).getTime();
  return Number.isNaN(time) ? 0 : time;
}

type Preview = { seat?: string; text: string };

/** The latest current statement in a meeting, for the LINE-style second line. */
function latestPreview({ packets }: MeetingData): Preview | undefined {
  let latest: { at: number; preview: Preview } | undefined;
  for (const entry of packets.new_packets) {
    if (entry.packet_state.version !== 'current') continue;
    const { header } = entry.packet;
    let preview: Preview | undefined;
    if (isPacketKind(entry, 'answer') || isPacketKind(entry, 'critique') || isPacketKind(entry, 'flash')) {
      preview = { seat: entry.packet.header.seat_id ?? undefined, text: entry.packet.body.body };
    } else if (isPacketKind(entry, 'note')) {
      preview = { text: entry.packet.body.text };
    } else if (isPacketKind(entry, 'synthesis')) {
      const body = entry.packet.body;
      preview = { seat: '統合結果', text: body.recommendation?.trim() || body.reception_summary };
    }
    if (!preview) continue;
    const at = timeOf(header.created_at);
    if (!latest || at >= latest.at) latest = { at, preview };
  }
  if (!latest) return undefined;
  const text = statementLead(latest.preview.text).text.replace(/\s+/g, ' ').trim();
  return text ? { ...latest.preview, text } : undefined;
}

type Source = 'facade' | 'fixture';
type SessionList = { source: Source; meetings: MeetingSummary[]; seen: Map<string, number> };
type Previews = Record<string, Preview | undefined>;
/** Each meeting's seats with their kinds (get_state's role), from the same read as the preview. */
type Rosters = Record<string, readonly RosterSeat[] | undefined>;
type Section = { key: Group; title: string; data: MeetingSummary[] };


const avatarSize = 48;

function GroupAvatar({ seatIds, roster }: { seatIds: string[]; roster?: readonly RosterSeat[] }) {
  const { colors } = useTheme();
  const seat = seatIds[0];
  if (!seat) return <View aria-hidden style={[styles.emptyAvatar, { backgroundColor: colors.pale }]} />;

  return (
    <SeatRosterProvider seats={roster ?? []}>
      <SeatAvatar seat={seat} size={avatarSize} />
    </SeatRosterProvider>
  );
}

function SessionRow({ meeting, source, preview, roster, seenAt, unreadCount }: {
  meeting: MeetingSummary; source: Source; preview?: Preview; roster?: readonly RosterSeat[];
  seenAt?: number; unreadCount?: number;
}) {
  const { colors, ui } = useTheme();
  const updatedAt = meeting.updated_at || meeting.created_at;
  const timestamp = meetingDate(updatedAt);
  const hasNew = seenAt !== undefined && Date.parse(updatedAt) > seenAt;
  const awaitingApproval = meeting.meeting_state === 'AWAITING_APPROVAL';
  const seatIds = meeting.real_seat_ids ?? meeting.seat_ids;
  const seatPreview = seatIds.join('・');
  const newCount = hasNew ? Math.max(1, unreadCount ?? 0) : 0;

  return (
    <Pressable accessibilityRole="button" accessibilityHint={newCount ? `新着${newCount}件` : undefined}
      onPress={() => navigationGate.run(() => router.push({
        pathname: '/meeting', params: { source, meetingId: meeting.meeting_id, updatedAt },
      }))}
      style={({ pressed }) => [styles.row, {
        backgroundColor: pressed ? colors.pressed : colors.listSurface, borderBottomColor: colors.border,
      }]}>
      <GroupAvatar seatIds={seatIds} roster={roster} />
      <View style={styles.details}>
        <View style={styles.line}>
          <Text numberOfLines={1} style={[ui.body, styles.lineText, styles.topic]}>{meeting.topic}</Text>
          {!!timestamp && <Text numberOfLines={1} style={[ui.muted, styles.timestamp]}>{timestamp}</Text>}
        </View>
        <View style={styles.line}>
          <Text numberOfLines={1} style={[ui.muted, styles.lineText, styles.preview]}>
            {preview ? `${preview.seat ? `${preview.seat}：` : ''}${preview.text}` : seatPreview}
          </Text>
          {awaitingApproval && (
            <View style={[styles.pill, { backgroundColor: colors.redBackground }]}>
              <Text style={[styles.pillText, { color: colors.red }]}>承認待ち</Text>
            </View>
          )}
          {newCount > 0 && (
            <View aria-hidden style={[styles.pill, { backgroundColor: colors.accent }]}>
              <Text style={[styles.pillText, { color: colors.onAccent }]}>{newCount}</Text>
            </View>
          )}
        </View>
      </View>
    </Pressable>
  );
}

function sectionsOf(meetings: MeetingSummary[]): Section[] {
  const sorted = [...meetings].sort((a, b) =>
    timeOf(b.updated_at || b.created_at) - timeOf(a.updated_at || a.created_at));
  return (['awaiting', 'active', 'done'] as const)
    .map(key => ({ key, title: groupTitles[key], data: sorted.filter(item => groupOf(item.meeting_state) === key) }))
    .filter(section => section.data.length > 0);
}

export default function SessionsScreen() {
  const { colors, ui } = useTheme();
  const [list, setList] = useState<SessionList>();
  const [previews, setPreviews] = useState<Previews>({});
  const [rosters, setRosters] = useState<Rosters>({});
  const [unreadCounts, setUnreadCounts] = useState<Record<string, number>>({});
  const [error, setError] = useState<FacadeErrorKind>();
  const [loading, setLoading] = useState(true);
  const [useSamples, setUseSamples] = useState(false);
  const [attempt, setAttempt] = useState(0);

  useFocusEffect(useCallback(() => {
    let focused = true;
    setLoading(true);
    setError(undefined);

    async function load() {
      try {
        // First run with nothing saved: claim the connection from this device's facade (no-op once
        // settings exist, and at most once per launch). Samples mode never claims.
        if (!useSamples) await pairIfUnconfigured();
        if (!focused) return;
        const { facadeUrl, token } = await loadSettings();
        if (!focused) return;
        const source = !useSamples && facadeUrl.trim() ? 'facade' : 'fixture';
        const meetings = source === 'facade'
          ? await fetchMeetings(facadeUrl, token)
          : loadFixtureMeetings();
        const seen = source === 'facade'
          ? await getMeetingSeenTimes(facadeUrl, meetings.map(meeting => meeting.meeting_id))
          : new Map<string, number>();
        if (!focused) return;
        setList({ source, meetings, seen });
        setUnreadCounts({});
        if (source === 'fixture') {
          const next: Previews = {};
          const nextRosters: Rosters = {};
          for (const { meeting_id: id } of meetings) {
            const data = loadFixtureMeeting(id);
            next[id] = data ? latestPreview(data) : undefined;
            nextRosters[id] = data?.state.seats;
          }
          setPreviews(next);
          setRosters(nextRosters);
        } else {
          // Best-effort previews from the existing meeting read; on failure the
          // row falls back to its seat list (any stale preview is cleared).
          for (const { meeting_id: id } of meetings) {
            void fetchMeeting(facadeUrl, token, id).then(data => {
              if (!focused) return;
              setPreviews(current => ({ ...current, [id]: latestPreview(data) }));
              const seenAt = seen.get(id);
              if (seenAt !== undefined) {
                const count = data.packets.new_packets.filter(entry =>
                  entry.packet_state.version === 'current' && Date.parse(entry.packet.header.created_at) > seenAt).length;
                setUnreadCounts(current => ({ ...current, [id]: count }));
              }
              setRosters(current => ({ ...current, [id]: data.state.seats }));
            }, () => {
              if (!focused) return;
              setPreviews(current => ({ ...current, [id]: undefined }));
              setRosters(current => ({ ...current, [id]: undefined }));
            });
          }
        }
      } catch (cause) {
        if (focused) {
          setList(undefined);
          setError(cause instanceof FacadeError ? cause.kind : 'http');
        }
      } finally {
        if (focused) setLoading(false);
      }
    }

    void load();
    return () => { focused = false; };
    // Changing attempt reruns the focused load when the user taps Retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attempt, useSamples]));

  function retry() {
    setAttempt(value => value + 1);
  }

  const header = (
    <ChatHeader title="セッション" large backgroundColor={colors.listSurface}>
      <HeaderIcon glyph="＋" label="新規セッション" onPress={() => navigationGate.run(() => router.push('/compose'))} />
      <HeaderIcon glyph="⚙" label="設定" onPress={() => navigationGate.run(() => router.push('/settings'))} />
    </ChatHeader>
  );

  if (error) {
    return (
      <View style={[styles.screen, { backgroundColor: colors.listSurface }]}>
        {header}
        <View style={styles.status}>
          <Text accessibilityLiveRegion="polite" style={[ui.body, styles.error, { color: colors.red }]}>{facadeErrorMessages[error]}</Text>
          <Pressable accessibilityRole="button" style={[ui.button, ui.primary]} onPress={retry}>
            <Text style={[ui.primaryText, ui.buttonText]}>再試行</Text>
          </Pressable>
          <Pressable accessibilityRole="button" style={ui.button} onPress={() => setUseSamples(true)}>
            <Text style={[ui.label, ui.buttonText]}>サンプル会議一覧を見る</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  return (
    <View style={[styles.screen, { backgroundColor: colors.listSurface }]}>
      {header}
      {!list ? <ActivityIndicator color={colors.accent} accessibilityLabel="読み込み中" style={styles.status} /> : (
        <SectionList
          style={{ backgroundColor: colors.listSurface }}
          sections={sectionsOf(list.meetings)}
          keyExtractor={item => item.meeting_id}
          renderItem={({ item }) => <SessionRow meeting={item} source={list.source} preview={previews[item.meeting_id]}
            roster={rosters[item.meeting_id]} seenAt={list.seen.get(item.meeting_id)} unreadCount={unreadCounts[item.meeting_id]} />}
          renderSectionHeader={({ section }) => (
            <Text accessibilityRole="header" style={[ui.muted, styles.sectionTitle, { backgroundColor: colors.listSurface }]}>
              {section.title}
            </Text>
          )}
          stickySectionHeadersEnabled={false}
          contentContainerStyle={styles.list}
          refreshControl={
            <RefreshControl
              refreshing={list.source === 'facade' && loading}
              onRefresh={() => { if (list.source === 'facade' && !loading) retry(); }}
              colors={[colors.accentText]} tintColor={colors.accentText} progressBackgroundColor={colors.surface}
            />
          }
          ListEmptyComponent={<Text style={[ui.muted, styles.note]}>セッションがありません</Text>}
          ListFooterComponent={<Text style={[ui.muted, styles.note]}>会議IDで直接開く場合は設定画面から。</Text>}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  list: { paddingBottom: 8 },
  sectionTitle: { fontSize: 12, fontWeight: '500', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 4 },
  row: {
    flexDirection: 'row', alignItems: 'center', gap: 12, paddingVertical: 10, paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  emptyAvatar: { width: avatarSize, height: avatarSize, borderRadius: avatarSize / 2 },
  details: { flex: 1, minWidth: 0, gap: 3 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  lineText: { flex: 1, minWidth: 0 },
  topic: { fontSize: 16, fontWeight: '600', lineHeight: lineHeightFor(16) },
  timestamp: { fontSize: 12, lineHeight: lineHeightFor(12), fontVariant: ['tabular-nums'], textAlign: 'right', flexShrink: 0, minWidth: 44 },
  preview: { fontSize: 14, lineHeight: lineHeightFor(14) },
  pill: { minWidth: 20, alignItems: 'center', borderRadius: 999, paddingHorizontal: 6, paddingVertical: 2, flexShrink: 0 },
  pillText: { fontSize: 11, lineHeight: lineHeightFor(11), fontWeight: '600' },
  note: { textAlign: 'center', padding: 16 },
  status: { alignItems: 'center', padding: 20, gap: 12 },
  error: { textAlign: 'center' },
});
