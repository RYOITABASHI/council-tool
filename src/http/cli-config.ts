import { accessSync, constants, existsSync, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { CLI_PRESETS, DEFAULT_EXECUTION_BOUNDS, type CliSeatConfig } from '../drivers/index.js';
import { bundledClaude } from '../drivers/claude.js';
import { resolveRemoteExecutor } from '../drivers/remote.js';

const executionBoundVars = {
  timeoutMs: 'COUNCIL_EXECUTION_TIMEOUT_MS',
  outputLimitBytes: 'COUNCIL_EXECUTION_OUTPUT_LIMIT_BYTES',
} as const;

function readBound(env: NodeJS.ProcessEnv, key: keyof typeof executionBoundVars): number {
  const name = executionBoundVars[key];
  const raw = env[name];
  if (raw === undefined || !raw.trim()) return DEFAULT_EXECUTION_BOUNDS[key];
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer: ${JSON.stringify(raw)}`);
  }
  return value;
}

export function resolveExecutionBounds(env: NodeJS.ProcessEnv): { timeoutMs: number; outputLimitBytes: number } {
  return { timeoutMs: readBound(env, 'timeoutMs'), outputLimitBytes: readBound(env, 'outputLimitBytes') };
}

export function resolveCliConfigs(env: NodeJS.ProcessEnv): Record<'codex' | 'claude', CliSeatConfig> {
  const configs: Record<'codex' | 'claude', CliSeatConfig> = {
    codex: { kind: 'codex' },
    claude: { kind: 'claude' },
  };
  const bounds = resolveExecutionBounds(env);
  const bundledCodex = env.COUNCIL_NATIVE_LIB_DIR && join(env.COUNCIL_NATIVE_LIB_DIR, 'libcouncil_codex.so');
  for (const kind of ['codex', 'claude'] as const) {
    const prefix = `COUNCIL_${kind.toUpperCase()}`;
    const command = env[`${prefix}_COMMAND`]?.trim();
    const args = env[`${prefix}_ARGS`]?.trim();
    if (command) configs[kind].command = command;
    else if (kind === 'codex' && bundledCodex && existsSync(bundledCodex)) configs[kind].command = bundledCodex;
    // Arguments are whitespace-split with no quoting or escaping support.
    if (args) configs[kind].args = args.split(/\s+/);
    if (env[executionBoundVars.timeoutMs]?.trim()) configs[kind].timeoutMs = bounds.timeoutMs;
    if (env[executionBoundVars.outputLimitBytes]?.trim()) configs[kind].outputLimitBytes = bounds.outputLimitBytes;
  }
  if (env.COUNCIL_CODEX_PROXY_SCRIPT) configs.codex.codexLauncherEnv = env;
  if (env.COUNCIL_CLAUDE_PROXY_SCRIPT) configs.claude.claudeLauncherEnv = env;
  const bundle = configs.claude.command ? undefined : bundledClaude(env);
  if (bundle) {
    configs.claude.command = bundle.command;
    configs.claude.args = [...bundle.args, ...(configs.claude.args ?? CLI_PRESETS.claude.args)];
  }
  return configs;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** Check whether the command selected by resolveCliConfigs can run. */
export function cliCommandResolvable(
  env: NodeJS.ProcessEnv,
  configs: ReturnType<typeof resolveCliConfigs>,
  kind: 'codex' | 'claude',
): { command: string; resolvable: boolean } {
  const pathEntries = env.PATH?.split(delimiter) ?? [];
  const command = configs[kind].command ?? CLI_PRESETS[kind].command;
  const candidates = command.includes('/') ? [command] : pathEntries.map(entry => join(entry, command));
  return { command, resolvable: candidates.some(isExecutableFile) };
}

export function assertCliCommandsResolvable(
  env: NodeJS.ProcessEnv,
  configs: ReturnType<typeof resolveCliConfigs>,
): void {
  const kinds = env.COUNCIL_CLAUDE_COMMAND?.trim() ? ['codex', 'claude'] as const : ['codex'] as const;
  const remote = resolveRemoteExecutor(env);
  for (const kind of kinds) {
    if (remote?.kinds.has(kind)) continue;
    const { command, resolvable } = cliCommandResolvable(env, configs, kind);
    if (!resolvable) {
      throw new Error(`CLI command for kind "${kind}" is not resolvable on PATH: ${command}`);
    }
  }
}

type SeatAvailability = Record<'codex' | 'claude', boolean>;

const unavailable: SeatAvailability = { codex: false, claude: false };
const healthTimeoutMs = 1000;
const healthCacheMs = 5000;

/** Read the last fresh executor report and refresh on demand without waiting for I/O. */
export function createExecutorHealthCache(env: NodeJS.ProcessEnv): () => SeatAvailability {
  const remote = resolveRemoteExecutor(env);
  if (!remote || (!remote.kinds.has('codex') && !remote.kinds.has('claude'))) return () => unavailable;

  let cached = unavailable;
  let expiresAt = -Infinity;
  let refreshing = false;

  async function refresh(url: string, token: string) {
    try {
      const response = await fetch(new URL('/health', url), {
        headers: { authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(healthTimeoutMs),
      });
      const body: unknown = response.ok ? await response.json() : null;
      const kinds = body && typeof body === 'object' &&
        'internal' in body && body.internal === true && 'kinds' in body ? body.kinds : null;
      cached = {
        codex: !!kinds && typeof kinds === 'object' && 'codex' in kinds && kinds.codex === true,
        claude: !!kinds && typeof kinds === 'object' && 'claude' in kinds && kinds.claude === true,
      };
    } catch {
      cached = unavailable;
    } finally {
      expiresAt = performance.now() + healthCacheMs;
      refreshing = false;
    }
  }

  return () => {
    if (performance.now() < expiresAt) return cached;
    if (!refreshing) {
      refreshing = true;
      void refresh(remote.url, remote.token);
    }
    // Stale-while-revalidate: return the last report while its replacement is
    // fetched, so sparse polls do not flap to false on a healthy executor.
    // Before the first completed refresh `cached` is still the unavailable
    // value, and a failed refresh replaces it with unavailable, so an
    // unconfirmed or unreachable executor still reads false.
    return cached;
  };
}

/** Report, without failing, whether each CLI seat kind can run on this host. */
export function cliSeatKindAvailability(
  env: NodeJS.ProcessEnv,
  configs: ReturnType<typeof resolveCliConfigs>,
  executorKinds: SeatAvailability = unavailable,
): SeatAvailability {
  const remote = resolveRemoteExecutor(env);
  return {
    codex: remote?.kinds.has('codex') ? executorKinds.codex : cliCommandResolvable(env, configs, 'codex').resolvable,
    claude: remote?.kinds.has('claude') ? executorKinds.claude : cliCommandResolvable(env, configs, 'claude').resolvable,
  };
}
