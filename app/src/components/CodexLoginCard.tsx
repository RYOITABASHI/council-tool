import { useEffect, useState } from 'react';
import { Linking, Pressable, Text, View } from 'react-native';
import { councilHost, type CodexLoginStatus } from '../../modules/council-host';
import { useTheme } from './styles';

const labels: Record<CodexLoginStatus['state'], string> = {
  idle: '未サインイン',
  starting: '認証コードを取得中',
  awaiting_browser: 'ブラウザでサインインし、コードを入力してください',
  signed_in: 'サインイン済み',
  failed: 'サインインできませんでした。もう一度お試しください',
  timed_out: '認証がタイムアウトしました。もう一度お試しください',
  unavailable: 'この端末では Codex サインインを利用できません',
};

export function CodexLoginCard() {
  const { ui } = useTheme();
  const [status, setStatus] = useState<CodexLoginStatus>();
  const [starting, setStarting] = useState(false);
  const [feedback, setFeedback] = useState('');

  useEffect(() => {
    if (!councilHost?.getCodexLoginStatus || !councilHost.startCodexLogin) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const next = await councilHost?.getCodexLoginStatus?.();
        if (active) setStatus(next);
      } catch {
        if (active) setStatus(undefined);
      }
      if (active) timer = setTimeout(() => void poll(), 1000);
    };
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  if (!councilHost?.getCodexLoginStatus || !councilHost.startCodexLogin) return null;
  const authUrl = status?.state === 'awaiting_browser' ? status.url : null;
  const canStart = status?.state === 'idle' || status?.state === 'failed' || status?.state === 'timed_out';

  async function start() {
    setStarting(true);
    setFeedback('');
    try {
      await councilHost?.startCodexLogin?.();
    } catch {
      setFeedback('サインインを開始できませんでした');
    } finally {
      setStarting(false);
    }
  }

  async function openBrowser(url: string) {
    setFeedback('');
    try {
      await Linking.openURL(url);
    } catch {
      setFeedback('ブラウザを開けませんでした');
    }
  }

  return (
    <View style={ui.card}>
      <Text accessibilityRole="header" style={ui.title}>Codex サインイン</Text>
      <Text accessibilityLiveRegion="polite" style={ui.muted}>
        {status ? labels[status.state] : 'サインイン状態を取得中'}
      </Text>
      {canStart && (
        <Pressable accessibilityRole="button" disabled={starting}
          style={[ui.button, starting && ui.disabled]} onPress={() => void start()}>
          <Text style={[ui.label, ui.buttonText]}>サインインを開始</Text>
        </Pressable>
      )}
      {authUrl && status?.code && (
        <>
          <Text selectable style={ui.label}>{status.code}</Text>
          <Pressable accessibilityRole="link" style={ui.button}
            onPress={() => void openBrowser(authUrl)}>
            <Text style={[ui.label, ui.buttonText]}>ブラウザで認証ページを開く</Text>
          </Pressable>
        </>
      )}
      {!!feedback && <Text accessibilityLiveRegion="polite" style={ui.muted}>{feedback}</Text>}
    </View>
  );
}
