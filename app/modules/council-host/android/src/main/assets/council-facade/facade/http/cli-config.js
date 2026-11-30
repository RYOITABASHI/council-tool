import { accessSync, constants, statSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { CLI_PRESETS, DEFAULT_EXECUTION_BOUNDS } from '../drivers/index.js';
import { resolveRemoteExecutor } from '../drivers/remote.js';
const executionBoundVars = {
    timeoutMs: 'COUNCIL_EXECUTION_TIMEOUT_MS',
    outputLimitBytes: 'COUNCIL_EXECUTION_OUTPUT_LIMIT_BYTES',
};
function readBound(env, key) {
    const name = executionBoundVars[key];
    const raw = env[name];
    if (raw === undefined || !raw.trim())
        return DEFAULT_EXECUTION_BOUNDS[key];
    const value = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive integer: ${JSON.stringify(raw)}`);
    }
    return value;
}
export function resolveExecutionBounds(env) {
    return { timeoutMs: readBound(env, 'timeoutMs'), outputLimitBytes: readBound(env, 'outputLimitBytes') };
}
export function resolveCliConfigs(env) {
    const configs = {
        codex: { kind: 'codex' },
        claude: { kind: 'claude' },
    };
    const bounds = resolveExecutionBounds(env);
    for (const kind of ['codex', 'claude']) {
        const prefix = `COUNCIL_${kind.toUpperCase()}`;
        const command = env[`${prefix}_COMMAND`]?.trim();
        const args = env[`${prefix}_ARGS`]?.trim();
        if (command)
            configs[kind].command = command;
        // Arguments are whitespace-split with no quoting or escaping support.
        if (args)
            configs[kind].args = args.split(/\s+/);
        if (env[executionBoundVars.timeoutMs]?.trim())
            configs[kind].timeoutMs = bounds.timeoutMs;
        if (env[executionBoundVars.outputLimitBytes]?.trim())
            configs[kind].outputLimitBytes = bounds.outputLimitBytes;
    }
    return configs;
}
function isExecutableFile(path) {
    try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
    }
    catch {
        return false;
    }
}
/** The one resolution rule shared by the startup assertion and /health: env overrides, then PATH. */
function cliCommandResolvable(env, configs, kind) {
    const pathEntries = env.PATH?.split(delimiter) ?? [];
    const command = configs[kind].command ?? CLI_PRESETS[kind].command;
    const candidates = command.includes('/') ? [command] : pathEntries.map(entry => join(entry, command));
    return { command, resolvable: candidates.some(isExecutableFile) };
}
export function assertCliCommandsResolvable(env, configs) {
    const kinds = env.COUNCIL_CLAUDE_COMMAND?.trim() ? ['codex', 'claude'] : ['codex'];
    const remote = resolveRemoteExecutor(env);
    for (const kind of kinds) {
        if (remote?.kinds.has(kind))
            continue;
        const { command, resolvable } = cliCommandResolvable(env, configs, kind);
        if (!resolvable) {
            throw new Error(`CLI command for kind "${kind}" is not resolvable on PATH: ${command}`);
        }
    }
}
/** Report, without failing, whether each CLI seat kind can run on this host. */
export function cliSeatKindAvailability(env, configs) {
    const remote = resolveRemoteExecutor(env);
    return {
        codex: remote?.kinds.has('codex') || cliCommandResolvable(env, configs, 'codex').resolvable,
        claude: remote?.kinds.has('claude') || cliCommandResolvable(env, configs, 'claude').resolvable,
    };
}
