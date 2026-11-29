import AsyncStorage from '@react-native-async-storage/async-storage';
import { getInternalConnection } from '../modules/council-host';
import type { SeatKind } from './types';

export type DisplayStyle = 'line' | 'slack';

export const AGENT_PRESETS: { id: SeatKind; label: string; description: string }[] = [
  { id: 'codex-cli', label: 'Codex (CLI)', description: 'サブスクリプションの Codex CLI 席' },
  { id: 'claude-code-cli', label: 'Claude Code (CLI)', description: 'サブスクリプションの Claude Code CLI 席' },
  { id: 'api', label: 'API席', description: 'API キーで接続する席' },
  { id: 'local', label: 'ローカル席', description: '端末上のローカルモデル席' },
];

export const displayStyles = [
  { value: 'line', label: 'ライン風' },
  { value: 'slack', label: 'スレッド風' },
] as const;

export interface Settings {
  facadeUrl: string;
  token: string;
  meetingId: string;
  displayStyle: DisplayStyle;
  selectedAgents: string[];
}

const SETTINGS_KEY = 'council.settings';
const defaultAgentIds = ['codex-cli', 'claude-code-cli'];
function defaultSettings(): Settings {
  return { facadeUrl: '', token: '', meetingId: '', displayStyle: 'line', selectedAgents: [...defaultAgentIds] };
}

async function readSettings(): Promise<Settings> {
  const raw = await AsyncStorage.getItem(SETTINGS_KEY);
  try {
    const value: unknown = raw === null ? null : JSON.parse(raw);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return defaultSettings();
    const settings = value as Record<string, unknown>;
    return {
      facadeUrl: typeof settings.facadeUrl === 'string' ? settings.facadeUrl : '',
      token: typeof settings.token === 'string' ? settings.token : '',
      meetingId: typeof settings.meetingId === 'string' ? settings.meetingId : '',
      displayStyle: settings.displayStyle === 'slack' ? 'slack' : 'line',
      selectedAgents: Array.isArray(settings.selectedAgents)
        ? settings.selectedAgents.filter((id): id is string =>
          AGENT_PRESETS.some(preset => preset.id === id))
        : [...defaultAgentIds],
    };
  } catch {
    return defaultSettings();
  }
}

export async function loadSavedSettings(): Promise<Settings> {
  try {
    await pendingWrite;
    return await readSettings();
  } catch {
    return defaultSettings();
  }
}

export async function loadSettings(): Promise<Settings> {
  const [saved, internal] = await Promise.all([loadSavedSettings(), getInternalConnection()]);
  return internal ? { ...saved, ...internal } : saved;
}

let pendingWrite: Promise<void> = Promise.resolve();

/**
 * Saves a connection only if none is saved yet, checked and written inside the same write queue as
 * saveSettings, so a connection saved by hand (before or meanwhile) always wins. Resolves to
 * whether it was written.
 */
export function saveConnectionIfUnset(connection: Pick<Settings, 'facadeUrl' | 'token'>): Promise<boolean> {
  const write = pendingWrite.then(async () => {
    const settings = await readSettings();
    if (settings.facadeUrl.trim() || settings.token.trim()) return false;
    await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, ...connection }));
    return true;
  });
  pendingWrite = write.then(() => undefined, () => undefined);
  return write;
}

export function saveSettings(patch: Partial<Settings>): Promise<void> {
  const write = pendingWrite.then(async () => {
    const settings = await readSettings();
    await AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...settings, ...patch }));
  });
  pendingWrite = write.catch(() => undefined);
  return write;
}

function meetingSeenKey(facadeUrl: string, id: string): string {
  return 'council.meetingSeen:' + JSON.stringify([facadeUrl.trim().replace(/\/+$/, ''), id]);
}

let pendingSeenWrite: Promise<void> = Promise.resolve();

export function markMeetingSeen(facadeUrl: string, id: string, timestamp: number): Promise<void> {
  if (!Number.isFinite(timestamp)) return Promise.resolve();
  const key = meetingSeenKey(facadeUrl, id);
  const write = pendingSeenWrite.then(async () => {
    const previous = Number(await AsyncStorage.getItem(key) ?? NaN);
    if (!Number.isFinite(previous) || timestamp > previous) {
      await AsyncStorage.setItem(key, String(timestamp));
    }
  });
  pendingSeenWrite = write.catch(() => undefined);
  return write;
}

export async function getMeetingSeenTimes(facadeUrl: string, ids: string[]): Promise<Map<string, number>> {
  const seen = new Map<string, number>();
  if (!ids.length) return seen;
  try {
    await pendingSeenWrite;
    const keys = ids.map(id => meetingSeenKey(facadeUrl, id));
    const values = new Map(await AsyncStorage.multiGet(keys));
    ids.forEach((id, index) => {
      const value = values.get(keys[index]);
      if (value && Number.isFinite(Number(value))) seen.set(id, Number(value));
    });
  } catch {
    // Local read markers are optional; the meeting list still loads.
  }
  return seen;
}
