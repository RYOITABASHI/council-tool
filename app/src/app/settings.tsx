import { openURL } from 'expo-linking';
import { router } from 'expo-router';
import { useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator, KeyboardAvoidingView, Platform, Pressable, ScrollView, StyleSheet, Switch,
  Text, TextInput, View,
} from 'react-native';
import { councilHost, type ClaudeLoginStatus, type InternalExecutorStatus } from '../../modules/council-host';
import { CodexLoginCard } from '../components/CodexLoginCard';
import { useTheme } from '../components/styles';
import { AGENT_PRESETS, displayStyles, loadSavedSettings, loadSettings, saveSettings } from '../storage';
import type { Settings } from '../storage';

const saveError = '設定を保存できませんでした。もう一度お試しください';

export default function SettingsScreen() {
  const { colors, ui } = useTheme();
  const [settings, setSettings] = useState<Settings>();
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [claudeLogin, setClaudeLogin] = useState<ClaudeLoginStatus>();
  const [claudeBusy, setClaudeBusy] = useState(false);
  const [claudeFeedback, setClaudeFeedback] = useState('');
  useEffect(() => {
    if (!councilHost?.getClaudeLoginStatus) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const status = await councilHost?.getClaudeLoginStatus?.();
        if (active) setClaudeLogin(status);
      } catch {
        if (active) setClaudeLogin(undefined);
      }
      if (active) timer = setTimeout(poll, 1000);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  async function startClaudeLogin() {
    setClaudeBusy(true);
    setClaudeFeedback('');
    try {
      await councilHost?.startClaudeLogin?.();
      setClaudeLogin(previous => previous && { ...previous, state: 'starting', url: null });
    } catch {
      setClaudeFeedback('Claude サインインを開始できませんでした');
    } finally {
      setClaudeBusy(false);
    }
  }

  async function openClaudeLogin() {
    const url = claudeLogin?.url;
    if (!url) return;
    setClaudeFeedback('');
    try {
      await openURL(url);
    } catch {
      setClaudeFeedback('ブラウザを開けませんでした');
    }
  }

  const [executorConnected, setExecutorConnected] = useState<boolean>();
  const [executorBusy, setExecutorBusy] = useState(false);
  const [executorFeedback, setExecutorFeedback] = useState('');
  const [internalExecutorStatus, setInternalExecutorStatus] = useState<InternalExecutorStatus>();
  const [internalExecutorBusy, setInternalExecutorBusy] = useState(false);
  const [internalExecutorFeedback, setInternalExecutorFeedback] = useState('');
  const feedbackTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    let active = true;
    void loadSavedSettings().then(value => { if (active) setSettings(value); });
    return () => {
      active = false;
      clearTimeout(feedbackTimer.current);
    };
  }, []);

  useEffect(() => {
    let active = true;
    void councilHost?.getExecutorStatus?.().then(value => {
      if (active) setExecutorConnected(value);
    }).catch(() => {
      if (active) setExecutorFeedback('実行器の設定を読み込めませんでした');
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    if (internalExecutorBusy || !councilHost?.getInternalExecutorStatus) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;

    async function refresh() {
      try {
        const status = await councilHost?.getInternalExecutorStatus?.();
        if (active) setInternalExecutorStatus(status);
      } catch {
        if (active) setInternalExecutorStatus(undefined);
      } finally {
        if (active) timer = setTimeout(() => void refresh(), 2000);
      }
    }

    void refresh();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [internalExecutorBusy]);

  if (!settings) return <ActivityIndicator accessibilityLabel="読み込み中" color={colors.accent} style={styles.loading} />;

  function edit(patch: Partial<Settings>) {
    setSettings(previous => previous && { ...previous, ...patch });
    setFeedback('');
  }

  function savePreference(patch: Partial<Settings>) {
    edit(patch);
    void saveSettings(patch).catch(() => setFeedback(saveError));
  }

  const connection = { facadeUrl: settings.facadeUrl.trim(), token: settings.token.trim() };
  const meetingId = settings.meetingId.trim();

  async function saveConnection(open: boolean) {
    if (busy) return;
    setBusy(true);
    setFeedback('');
    clearTimeout(feedbackTimer.current);
    try {
      const patch = open ? { ...connection, meetingId } : connection;
      await saveSettings(patch);
      edit(patch);
      if (open) {
        const source = (await loadSettings()).facadeUrl ? 'facade' : 'fixture';
        router.push({ pathname: '/meeting', params: { source, meetingId } });
      } else {
        setFeedback('保存しました');
        feedbackTimer.current = setTimeout(() => setFeedback(''), 2200);
      }
    } catch {
      setFeedback(saveError);
    } finally {
      setBusy(false);
    }
  }

  async function updateExecutor(clear: boolean) {
    if (executorBusy || !councilHost?.claimExecutor || !councilHost.clearExecutorToken) return;
    setExecutorBusy(true);
    setExecutorFeedback('');
    try {
      if (clear) await councilHost.clearExecutorToken();
      else await councilHost.claimExecutor();
      setExecutorConnected(!clear);
      setExecutorFeedback('内蔵ファサードの次回起動時に反映されます');
    } catch {
      setExecutorFeedback(clear ? 'トークンを削除できませんでした' : '実行器とペアリングできませんでした');
    } finally {
      setExecutorBusy(false);
    }
  }

  async function updateInternalExecutor(enabled: boolean) {
    if (internalExecutorBusy || !councilHost?.setInternalExecutorEnabled) return;
    setInternalExecutorBusy(true);
    setInternalExecutorFeedback('');
    try {
      await councilHost.setInternalExecutorEnabled(enabled);
      setInternalExecutorStatus(previous => previous && { ...previous, enabled });
      setInternalExecutorFeedback('Council ホストの次回起動時に反映されます');
    } catch {
      setInternalExecutorFeedback(saveError);
    } finally {
      setInternalExecutorBusy(false);
    }
  }

  return (
    <KeyboardAvoidingView style={styles.screen} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>接続</Text>
          <Text style={ui.label}>ファサードURL</Text>
          <TextInput accessibilityLabel="ファサードURL" style={ui.input}
            value={settings.facadeUrl} onChangeText={facadeUrl => edit({ facadeUrl })}
            editable={!busy} placeholder="https://host:port" placeholderTextColor={colors.muted}
            keyboardType="url" autoCapitalize="none" autoCorrect={false} />
          <Text style={ui.label}>トークン</Text>
          <TextInput accessibilityLabel="トークン" style={ui.input}
            value={settings.token} onChangeText={token => edit({ token })}
            editable={!busy} secureTextEntry autoCapitalize="none" autoCorrect={false} />
          <Pressable accessibilityRole="button" disabled={busy} style={ui.button}
            onPress={() => void saveConnection(false)}>
            <Text style={[ui.label, ui.buttonText]}>保存</Text>
          </Pressable>
          {!!feedback && <Text accessibilityLiveRegion="polite" style={ui.muted}>{feedback}</Text>}
        </View>

        {councilHost?.getExecutorStatus && councilHost.claimExecutor && councilHost.clearExecutorToken && (
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.title}>外部実行器</Text>
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {executorConnected === undefined ? '接続状態を取得中' : executorConnected ? 'トークン取得済み' : '未接続'}
            </Text>
            <Pressable accessibilityRole="button" disabled={executorBusy || executorConnected === undefined}
              style={[ui.button, (executorBusy || executorConnected === undefined) && ui.disabled]}
              onPress={() => void updateExecutor(executorConnected === true)}>
              <Text style={[ui.label, ui.buttonText]}>{executorConnected ? 'トークンを削除' : '実行器とペアリング'}</Text>
            </Pressable>
            {!!executorFeedback && <Text accessibilityLiveRegion="polite" style={ui.muted}>{executorFeedback}</Text>}
          </View>
        )}

        {councilHost?.getInternalExecutorStatus && councilHost.setInternalExecutorEnabled && (
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.title}>内蔵実行器</Text>
            <View style={styles.switchRow}>
              <Text style={ui.label}>内蔵実行器を有効にする</Text>
              <Switch accessibilityLabel="内蔵実行器を有効にする"
                value={internalExecutorStatus?.enabled ?? false}
                disabled={internalExecutorBusy || !internalExecutorStatus}
                onValueChange={enabled => void updateInternalExecutor(enabled)} />
            </View>
            <Text style={ui.muted}>
              {internalExecutorStatus
                ? `${internalExecutorStatus.running ? '稼働中' : '停止中'}・再起動 ${internalExecutorStatus.restartCount} 回`
                : '稼働状態を取得中'}
            </Text>
            {!!internalExecutorFeedback && (
              <Text accessibilityLiveRegion="polite" style={ui.muted}>{internalExecutorFeedback}</Text>
            )}
          </View>
        )}

        <CodexLoginCard />
        {claudeLogin?.available && councilHost?.startClaudeLogin && (
          <View style={ui.card}>
            <Text accessibilityRole="header" style={ui.title}>Claude サインイン</Text>
            <Text accessibilityLiveRegion="polite" style={ui.muted}>
              {claudeLogin.state === 'starting' ? '認証を準備中' :
                claudeLogin.state === 'waiting' ? 'ブラウザでの承認を待っています' :
                claudeLogin.state === 'error' ? 'サインインに失敗しました' :
                claudeLogin.signedIn ? 'サインイン済み' : '未サインイン'}
            </Text>
            {claudeLogin.url ? (
              <Pressable accessibilityRole="button" style={ui.button}
                onPress={() => void openClaudeLogin()}>
                <Text style={[ui.label, ui.buttonText]}>ブラウザで承認する</Text>
              </Pressable>
            ) : (
              <Pressable accessibilityRole="button" disabled={claudeBusy || claudeLogin.state === 'starting'}
                style={[ui.button, (claudeBusy || claudeLogin.state === 'starting') && ui.disabled]}
                onPress={() => void startClaudeLogin()}>
                <Text style={[ui.label, ui.buttonText]}>
                  {claudeLogin.signedIn ? 'サインインし直す' : 'サインインを開始'}
                </Text>
              </Pressable>
            )}
            {!!claudeFeedback && <Text accessibilityLiveRegion="polite" style={ui.muted}>{claudeFeedback}</Text>}
          </View>
        )}

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>呼び出すエージェント</Text>
          {AGENT_PRESETS.map(({ id, label, description }) => {
            const checked = settings.selectedAgents.includes(id);
            return (
              <Pressable key={id} accessibilityRole="checkbox" accessibilityState={{ checked }}
                style={styles.agent}
                onPress={() => savePreference({
                  selectedAgents: checked
                    ? settings.selectedAgents.filter(selected => selected !== id)
                    : [...settings.selectedAgents, id],
                })}>
                <View style={[styles.check, { borderColor: colors.accent }, checked && ui.primary]} aria-hidden>
                  {checked && <Text style={ui.primaryText}>✓</Text>}
                </View>
                <View style={styles.agentDetails}>
                  <Text style={ui.label}>{label}</Text>
                  <Text style={ui.muted}>{description}</Text>
                </View>
              </Pressable>
            );
          })}
          <Text style={ui.muted}>選択は新規セッションの作成時に使われます。</Text>
        </View>

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>表示スタイル</Text>
          <View style={styles.segmented}>
            {displayStyles.map(({ value, label }) => {
              const selected = settings.displayStyle === value;
              return (
                <Pressable key={value} accessibilityRole="button" accessibilityState={{ selected }}
                  style={[ui.button, styles.segment, selected && ui.primary]}
                  onPress={() => savePreference({ displayStyle: value })}>
                  <Text style={[selected ? ui.primaryText : ui.label, ui.buttonText]}>{label}</Text>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={ui.card}>
          <Text accessibilityRole="header" style={ui.title}>会議IDで開く</Text>
          <TextInput accessibilityLabel="会議ID" style={ui.input}
            value={settings.meetingId} onChangeText={value => edit({ meetingId: value })}
            editable={!busy} autoCapitalize="none" autoCorrect={false} />
          <Pressable accessibilityRole="button" disabled={busy || !meetingId}
            style={[ui.button, ui.primary, (busy || !meetingId) && ui.disabled]}
            onPress={() => void saveConnection(true)}>
            <Text style={[ui.primaryText, ui.buttonText]}>開く</Text>
          </Pressable>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  loading: { padding: 20 },
  content: { width: '100%', maxWidth: 560, alignSelf: 'center', padding: 12, gap: 12 },
  agent: { flexDirection: 'row', gap: 10, alignItems: 'center', paddingVertical: 6, minHeight: 44 },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  agentDetails: { flex: 1 },
  check: {
    width: 24, height: 24, borderRadius: 12, borderWidth: 1,
    alignItems: 'center', justifyContent: 'center',
  },
  segmented: { flexDirection: 'row', gap: 4 },
  segment: { flex: 1 },
});
