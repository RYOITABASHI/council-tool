import { openURL } from 'expo-linking';
import { useEffect, useState } from 'react';
import { Pressable, Text, TextInput, View } from 'react-native';
import { councilHost, type ClaudeLoginStatus } from '../../modules/council-host';
import { useTheme } from './styles';

export function ClaudeLoginCard() {
  const { colors, ui } = useTheme();
  const [claudeLogin, setClaudeLogin] = useState<ClaudeLoginStatus>();
  const [claudeBusy, setClaudeBusy] = useState(false);
  const [claudeFeedback, setClaudeFeedback] = useState('');
  const [code, setCode] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submitDisabled = submitting || !code.trim() || /[\r\n]/.test(code);

  useEffect(() => {
    if (!councilHost?.getClaudeLoginStatus) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const status = await councilHost?.getClaudeLoginStatus?.();
        if (active) {
          if (status?.state !== 'waiting') setCode('');
          setClaudeLogin(status);
        }
      } catch {
        if (active) {
          setCode('');
          setClaudeLogin(undefined);
        }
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

  async function submitCode() {
    if (submitDisabled || !councilHost?.submitClaudeLoginCode) return;
    const value = code.trim();
    setCode('');
    setSubmitting(true);
    setClaudeFeedback('');
    try {
      await councilHost.submitClaudeLoginCode(value);
    } catch {
      setClaudeFeedback('認証コードを送信できませんでした');
    } finally {
      setSubmitting(false);
    }
  }

  if (!claudeLogin?.available || !councilHost?.startClaudeLogin) return null;
  return (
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
      {claudeLogin.state === 'waiting' && councilHost.submitClaudeLoginCode && (
        <>
          <TextInput
            accessibilityLabel="Claude 認証コード"
            placeholder="Claude 認証コード"
            placeholderTextColor={colors.muted}
            style={ui.input}
            autoCapitalize="none"
            autoCorrect={false}
            secureTextEntry
            value={code}
            onChangeText={setCode}
          />
          <Pressable accessibilityRole="button" disabled={submitDisabled}
            style={[ui.button, submitDisabled && ui.disabled]}
            onPress={() => void submitCode()}>
            <Text style={[ui.label, ui.buttonText]}>コードを送信</Text>
          </Pressable>
        </>
      )}
      {!!claudeFeedback && <Text accessibilityLiveRegion="polite" style={ui.muted}>{claudeFeedback}</Text>}
    </View>
  );
}
