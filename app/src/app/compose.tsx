import { router, useFocusEffect } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet,
  Text, TextInput, View,
} from 'react-native';
import { createMeeting, describeFacadeError, fetchCliSeatKinds, fetchPersonas, startMeeting } from '../api';
import { useTheme } from '../components/styles';
import { buildMeetingRequest, MAX_PERSPECTIVE_SEATS, MIN_PERSPECTIVE_SEATS, togglePersona } from '../personaSelection';
import { AGENT_PRESETS, loadSettings } from '../storage';
import type { Settings } from '../storage';
import type { CliSeatKinds, PersonaMetadata, SeatKind } from '../types';
import { navigationGate } from '../navigationGate';

const presets = AGENT_PRESETS.map(preset => ({
  ...preset,
  seat_id: preset.id === 'claude-code-cli' ? 'claude' : preset.id.replace(/-cli$/, ''),
}));

/** The /health key reporting a seat kind's availability; api and local seats are not reported there. */
const healthKey: Partial<Record<SeatKind, keyof CliSeatKinds>> = { 'codex-cli': 'codex', 'claude-code-cli': 'claude' };

/** Whether this host can run the kind: false only when /health says so; unknown counts as runnable. */
function unavailableOn(kinds: CliSeatKinds | undefined, kind: SeatKind): boolean {
  const key = healthKey[kind];
  return kinds !== undefined && key !== undefined && kinds[key] === false;
}

const unavailableNote = 'このホストでは実行できません';

/** How many seats of one kind a meeting may hold at most. */
const MAX_SEATS_PER_KIND = 5;

/**
 * The seat_ids for `count` seats of a kind: the base id first (so a single seat keeps the id it
 * has always had), then lettered suffixes — codex, codex-b, codex-c — so every seat is distinct.
 */
function seatIdsFor(base: string, count: number): string[] {
  return Array.from({ length: count }, (_, index) =>
    index === 0 ? base : `${base}-${String.fromCharCode('a'.charCodeAt(0) + index)}`);
}

export default function ComposeScreen() {
  const { colors, ui } = useTheme();
  const [settings, setSettings] = useState<Settings>();
  const [topic, setTopic] = useState('');
  // The user's explicit seat counts per kind; untouched kinds follow the default set (one seat
  // for each default kind, dropping kinds /health reports as unavailable, even when the report
  // arrives after other kinds were adjusted).
  const [seatCounts, setSeatCounts] = useState<Partial<Record<SeatKind, number>>>({});
  const [createdId, setCreatedId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [personas, setPersonas] = useState<PersonaMetadata[]>();
  const [personasFailed, setPersonasFailed] = useState(false);
  const [personaRetry, setPersonaRetry] = useState(0);
  const [registrySettings, setRegistrySettings] = useState<Settings>();
  const [selectedPersonas, setSelectedPersonas] = useState<string[]>([]);
  const [selectionReason, setSelectionReason] = useState('');
  const focused = useRef(false);
  const inFlight = useRef(false);
  // What /health reports for this host; undefined while loading or when it cannot be read ("unknown").
  const [seatKinds, setSeatKinds] = useState<CliSeatKinds>();

  useFocusEffect(useCallback(() => {
    let current = true;
    focused.current = true;
    void loadSettings().then(value => { if (current) setSettings(value); });
    return () => {
      current = false;
      focused.current = false;
    };
  }, []));

  const healthUrl = settings?.facadeUrl.trim() ?? '';
  useEffect(() => {
    if (!healthUrl) return;
    let current = true;
    void fetchCliSeatKinds(healthUrl).then(kinds => { if (current) setSeatKinds(kinds); });
    return () => { current = false; };
  }, [healthUrl]);

  const token = settings?.token ?? '';
  if (settings?.facadeUrl !== registrySettings?.facadeUrl || token !== (registrySettings?.token ?? '')) {
    setRegistrySettings(settings);
    setPersonas(undefined);
    setPersonasFailed(false);
    setSelectedPersonas([]);
    setSelectionReason('');
  }
  useEffect(() => {
    if (!healthUrl) return;
    let current = true;
    void fetchPersonas(healthUrl, token).then(
      entries => { if (current) setPersonas(entries); },
      () => { if (current) setPersonasFailed(true); },
    );
    return () => { current = false; };
  }, [healthUrl, token, personaRetry]);

  if (!settings) return <ActivityIndicator accessibilityLabel="読み込み中" color={colors.accent} style={styles.loading} />;

  const facadeUrl = settings.facadeUrl.trim();
  if (!facadeUrl) {
    return (
      <View style={styles.content}>
        <View style={ui.card}>
          <Text style={ui.body}>セッションを作成するにはサーバー接続が必要です</Text>
          <Pressable accessibilityRole="button" style={[ui.button, ui.primary]} onPress={() => navigationGate.run(() => router.push('/settings'))}>
            <Text style={[ui.primaryText, ui.buttonText]}>設定を開く</Text>
          </Pressable>
        </View>
      </View>
    );
  }

  // Kinds this host cannot run are left out of the default set (still selectable, with the note).
  const countFor = (id: SeatKind): number =>
    seatCounts[id] ?? (settings.selectedAgents.includes(id) && !unavailableOn(seatKinds, id) ? 1 : 0);
  const seats = presets.flatMap(({ id, seat_id }) =>
    seatIdsFor(seat_id, countFor(id)).map(seatId => ({ seat_id: seatId, kind: id })));
  const perspectiveRunner = (['codex-cli', 'claude-code-cli'] as const)
    .find(kind => !unavailableOn(seatKinds, kind));
  const request = buildMeetingRequest(topic.trim(), seats, selectedPersonas, selectionReason, perspectiveRunner);
  const canSubmit = !busy && (request !== undefined || createdId !== undefined);
  const formLocked = busy || createdId !== undefined;

  async function submit() {
    if (!canSubmit || inFlight.current || !settings) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      let meetingId = createdId;
      if (meetingId === undefined) {
        if (!request) return;
        const result = await createMeeting(facadeUrl, token, request);
        meetingId = result.meeting_id;
        setCreatedId(meetingId);
      }
      await startMeeting(facadeUrl, token, meetingId);
      navigationGate.run(() => {
        if (focused.current) router.replace({ pathname: '/meeting', params: { source: 'facade', meetingId } });
      });
    } catch (cause) {
      setError(describeFacadeError(cause));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <View style={ui.card}>
          <Text style={ui.label}>議題</Text>
          <TextInput accessibilityLabel="議題" style={[ui.input, styles.topic]} multiline
            value={topic} onChangeText={setTopic} editable={!formLocked} textAlignVertical="top" />
        </View>
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>エージェント席</Text>
          {presets.map(({ id, label, description, seat_id }) => {
            const count = countFor(id);
            const active = count > 0;
            const unavailable = unavailableOn(seatKinds, id);
            const setCount = (next: number) =>
              setSeatCounts(previous => ({ ...previous, [id]: Math.max(0, Math.min(MAX_SEATS_PER_KIND, next)) }));
            return (
              <View key={id} style={[ui.button, styles.seat, active && ui.primary]}>
                <View style={styles.seatHeading}>
                  <Text style={[active ? ui.primaryText : ui.label, styles.seatLabel]}>{label}</Text>
                  {seatIdsFor(seat_id, count).map(seatId => (
                    <Text key={seatId} numberOfLines={1} style={ui.chip}>{seatId}</Text>
                  ))}
                </View>
                <Text style={[ui.muted, active && { color: colors.onAccent }]}>{description}</Text>
                {unavailable && (
                  <Text style={[ui.muted, { color: active ? colors.onAccent : colors.red }]}>{unavailableNote}</Text>
                )}
                <View style={styles.stepper}>
                  <Text style={[ui.label, active && ui.primaryText]}>席数</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel={`${label}の席を減らす`}
                    accessibilityState={{ disabled: formLocked || count === 0 }}
                    disabled={formLocked || count === 0} style={[ui.button, styles.stepButton]}
                    onPress={() => setCount(count - 1)}>
                    <Text style={[ui.label, styles.stepGlyph]}>-</Text>
                  </Pressable>
                  <Text accessibilityLabel={`${label}の席数 ${count}`}
                    style={[ui.label, styles.stepCount, active && ui.primaryText]}>{count}</Text>
                  <Pressable accessibilityRole="button" accessibilityLabel={`${label}の席を増やす`}
                    accessibilityState={{ disabled: formLocked || count >= MAX_SEATS_PER_KIND }}
                    disabled={formLocked || count >= MAX_SEATS_PER_KIND} style={[ui.button, styles.stepButton]}
                    onPress={() => setCount(count + 1)}>
                    <Text style={[ui.label, styles.stepGlyph]}>+</Text>
                  </Pressable>
                </View>
              </View>
            );
          })}
        </View>
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>視点席を召喚</Text>
          <Text style={ui.muted}>
            任意で{MIN_PERSPECTIVE_SEATS}〜{MAX_PERSPECTIVE_SEATS}席を選べます。視点席は投票に参加しません。
          </Text>
          {personasFailed ? (
            <>
              <Text accessibilityLiveRegion="polite" style={[ui.body, { color: colors.red }]}>視点席を読み込めませんでした</Text>
              <Pressable accessibilityRole="button" disabled={formLocked}
                style={[ui.button, formLocked && ui.disabled]} onPress={() => {
                  setPersonasFailed(false);
                  setPersonaRetry(value => value + 1);
                }}>
                <Text style={[ui.label, ui.buttonText]}>再読み込み</Text>
              </Pressable>
            </>
          ) : personas === undefined ? (
            <ActivityIndicator accessibilityLabel="視点席を読み込み中" color={colors.accent} />
          ) : personas.length === 0 ? (
            <Text style={ui.muted}>登録済みの視点席はありません</Text>
          ) : (
            <>
              {personas.map(persona => {
                const selected = selectedPersonas.includes(persona.id);
                const disabled = formLocked || (!selected && selectedPersonas.length >= MAX_PERSPECTIVE_SEATS);
                return (
                  <View key={persona.id} style={[ui.button, styles.seat]}>
                    <Text style={ui.label}>{persona.name}</Text>
                    <Text style={ui.body}>{persona.description}</Text>
                    <View style={styles.seatHeading}>
                      {persona.tags.map((tag, index) => <Text key={index} style={ui.chip}>{tag}</Text>)}
                    </View>
                    <Text style={ui.body}>盲点：{persona.blind_spot}</Text>
                    <Pressable accessibilityRole="checkbox"
                      accessibilityLabel={`${persona.name}を視点席に選ぶ`}
                      accessibilityState={{ checked: selected, disabled }} disabled={disabled}
                      onPress={() => setSelectedPersonas(previous => togglePersona(previous, persona.id))}
                      style={[ui.button, selected && ui.primary, disabled && ui.disabled]}>
                      <Text style={[selected ? ui.primaryText : ui.label, ui.buttonText]}>
                        {selected ? '選択済み' : '選ぶ'}
                      </Text>
                    </Pressable>
                  </View>
                );
              })}
              <Text accessibilityLiveRegion="polite" style={ui.muted}>
                選択中 {selectedPersonas.length} / {MAX_PERSPECTIVE_SEATS}席
                {selectedPersonas.length === 1 ? '。あと1席選ぶか、選択を解除してください。' : ''}
              </Text>
              {selectedPersonas.length > 0 && (
                <>
                  {perspectiveRunner === undefined && <Text style={[ui.body, { color: colors.red }]}>
                    視点席の実行には利用可能なCLIが必要です
                  </Text>}
                  <Text style={ui.label}>選定理由（任意）</Text>
                  <TextInput accessibilityLabel="選定理由（任意）" style={ui.input} multiline
                    value={selectionReason} onChangeText={setSelectionReason} editable={!formLocked} textAlignVertical="top" />
                </>
              )}
            </>
          )}
        </View>
        {!!error && <Text accessibilityLiveRegion="polite" style={[ui.body, { color: colors.red }]}>{error}</Text>}
        {error && createdId !== undefined && (
          <Pressable accessibilityRole="button" style={ui.button} onPress={() =>
            navigationGate.run(() => router.push({ pathname: '/meeting', params: { source: 'facade', meetingId: createdId } }))}>
            <Text style={[ui.label, ui.buttonText]}>作成した会議を開く</Text>
          </Pressable>
        )}
        <Pressable accessibilityRole="button" accessibilityState={{ disabled: !canSubmit, busy }}
          disabled={!canSubmit} onPress={() => void submit()} style={[ui.button, ui.primary, !canSubmit && ui.disabled]}>
          <Text style={[ui.primaryText, ui.buttonText]}>作成して開始</Text>
        </Pressable>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  loading: { padding: 20 },
  content: { width: '100%', maxWidth: 560, alignSelf: 'center', padding: 12, gap: 12 },
  topic: { minHeight: 112, paddingVertical: 10 },
  seat: { alignItems: 'flex-start', gap: 2 },
  stepper: { flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'stretch', marginTop: 4 },
  stepButton: { minWidth: 44, paddingHorizontal: 0 },
  stepGlyph: { fontSize: 18, textAlign: 'center' },
  stepCount: { minWidth: 24, textAlign: 'center' },
  seatHeading: { flexDirection: 'row', alignItems: 'center', gap: 8, alignSelf: 'stretch', flexWrap: 'wrap' },
  // The label takes the heading row's spare width, so it is never boxed to its exact measured width.
  seatLabel: { flex: 1, minWidth: 0 },
});
