import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { initializeInternalHost } from '../../modules/council-host';
import { useThemeColors } from '../components/styles';
import { navigationGate } from '../navigationGate';

export default function RootLayout() {
  const colors = useThemeColors();
  useEffect(() => { void initializeInternalHost(); }, []);
  useEffect(() => {
    // Expo Router binds its imperative router in a layout effect.
    navigationGate.setReady(true);
    return () => navigationGate.setReady(false);
  }, []);
  return (
    <>
      <StatusBar style="auto" />
      <Stack screenOptions={{
        title: '首脳会議',
        headerTintColor: colors.ink,
        headerStyle: { backgroundColor: colors.header },
        headerShadowVisible: false,
        contentStyle: { backgroundColor: colors.page },
      }}>
        {/* The list and meeting screens draw their own thin LINE-style headers. */}
        <Stack.Screen name="index" options={{ title: 'セッション', headerShown: false }} />
        <Stack.Screen name="compose" options={{ title: '新規セッション' }} />
        <Stack.Screen name="meeting" options={{ title: '会議', headerShown: false }} />
        <Stack.Screen name="packet" options={{ title: '詳細', headerBackButtonDisplayMode: 'minimal' }} />
        <Stack.Screen name="settings" options={{ title: '設定' }} />
      </Stack>
    </>
  );
}
