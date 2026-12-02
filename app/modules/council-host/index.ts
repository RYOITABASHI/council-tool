import { requireOptionalNativeModule } from 'expo';
import { Platform } from 'react-native';

export interface HostStatus {
  supported: boolean;
  enabled: boolean;
  state: 'stopped' | 'starting' | 'running' | 'restarting';
  pid: number | null;
  lastHeartbeat: number | null;
  restartCount: number;
}

export interface InternalExecutorStatus {
  enabled: boolean;
  running: boolean;
  restartCount: number;
}

export interface CodexLoginStatus {
  state: 'idle' | 'starting' | 'awaiting_browser' | 'signed_in' | 'failed' | 'timed_out' | 'unavailable';
  url: string | null;
  code: string | null;
}

export interface ClaudeLoginStatus {
  available: boolean;
  signedIn: boolean;
  state: 'idle' | 'starting' | 'waiting' | 'signed_in' | 'error';
  url: string | null;
}

interface CouncilHostModule {
  startCodexLogin?(): Promise<void>;
  getCodexLoginStatus?(): Promise<CodexLoginStatus>;
  startClaudeLogin?(): Promise<void>;
  submitClaudeLoginCode?(code: string): Promise<void>;
  getClaudeLoginStatus?(): Promise<ClaudeLoginStatus>;
  getStatus(): Promise<HostStatus>;
  start(): Promise<void>;
  stop(): Promise<void>;
  getToken(): Promise<string>;
  getInternalExecutorStatus?(): Promise<InternalExecutorStatus>;
  setInternalExecutorEnabled?(enabled: boolean): Promise<void>;
  getExecutorStatus?(): Promise<boolean>;
  claimExecutor?(): Promise<void>;
  clearExecutorToken?(): Promise<void>;
}

export const councilHost = Platform.OS === 'android'
  ? requireOptionalNativeModule<CouncilHostModule>('CouncilHost')
  : null;

let startup: Promise<void> | undefined;

async function startInternalHost(): Promise<void> {
  if (!councilHost) return;
  const status = await councilHost.getStatus();
  if (!status.supported || !status.enabled || status.state === 'running') return;
  if (status.state === 'stopped') await councilHost.start();
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const current = await councilHost.getStatus();
    if (!current.enabled || current.state === 'running' || current.state === 'restarting') return;
    await new Promise<void>(resolve => setTimeout(resolve, 250));
  }
}

export function initializeInternalHost(): Promise<void> {
  startup ??= startInternalHost().catch(() => undefined);
  return startup;
}

export async function getInternalConnection() {
  if (!councilHost) return undefined;
  await initializeInternalHost();
  try {
    const status = await councilHost.getStatus();
    if (!status.enabled || status.state !== 'running') return undefined;
    return { facadeUrl: 'http://127.0.0.1:8790', token: await councilHost.getToken() };
  } catch {
    return undefined;
  }
}
