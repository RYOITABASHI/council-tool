import { CliExecutionError, CLI_STDERR_TAIL_BYTES, DEFAULT_EXECUTION_BOUNDS, runCli } from './index.js';
export function resolveRemoteExecutor(env) {
    const url = env.COUNCIL_EXECUTOR_URL?.trim();
    const token = env.COUNCIL_EXECUTOR_TOKEN?.trim();
    if (!url || !token)
        return undefined;
    const kinds = env.COUNCIL_EXECUTOR_KINDS ?? 'codex,claude';
    return { url, token, kinds: new Set(kinds.split(',').map(kind => kind.trim())) };
}
export function createSeatExecutor(env) {
    const remote = resolveRemoteExecutor(env);
    if (!remote)
        return runCli;
    return async (config, prompt) => {
        if (config.kind === 'antigravity' || !remote.kinds.has(config.kind))
            return runCli(config, prompt);
        const { timeoutMs = DEFAULT_EXECUTION_BOUNDS.timeoutMs, outputLimitBytes = DEFAULT_EXECUTION_BOUNDS.outputLimitBytes, } = config;
        const abort = new AbortController();
        const deadline = performance.now() + timeoutMs + 10000;
        let timer;
        function checkDeadline() {
            const remaining = deadline - performance.now();
            if (remaining <= 0)
                abort.abort();
            else
                timer = setTimeout(checkDeadline, Math.min(Math.ceil(remaining), 2147483647));
        }
        checkDeadline();
        try {
            const response = await fetch(new URL('/execute', remote.url), {
                method: 'POST',
                headers: { authorization: `Bearer ${remote.token}`, 'content-type': 'application/json' },
                body: JSON.stringify({ kind: config.kind, prompt, timeout_ms: timeoutMs, output_limit_bytes: outputLimitBytes }),
                redirect: 'error',
                signal: abort.signal,
            });
            if (!response.ok || !response.body)
                throw new Error(`Executor HTTP status ${response.status}`);
            // A single output byte can take up to six bytes when escaped in JSON.
            const wireLimit = 6 * (outputLimitBytes + CLI_STDERR_TAIL_BYTES) + 512;
            const chunks = [];
            let size = 0;
            for await (const chunk of response.body) {
                size += chunk.byteLength;
                if (size > wireLimit) {
                    abort.abort();
                    throw new CliExecutionError('output_overflow', 'Executor response exceeded its receive limit');
                }
                chunks.push(Buffer.from(chunk));
            }
            const result = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
            if (!result || typeof result !== 'object' ||
                !('stdout' in result) || typeof result.stdout !== 'string' ||
                !('stderr_tail' in result) || typeof result.stderr_tail !== 'string' ||
                !('disposition' in result))
                throw new Error('Invalid executor response');
            const { disposition, stdout, stderr_tail } = result;
            if (disposition !== 'completed' && disposition !== 'execution_error' &&
                disposition !== 'execution_timeout' && disposition !== 'output_overflow') {
                throw new Error('Invalid executor disposition');
            }
            if (Buffer.byteLength(stdout) > outputLimitBytes) {
                throw new CliExecutionError('output_overflow', 'Executor stdout exceeded its output limit');
            }
            if (disposition === 'completed')
                return stdout;
            throw new CliExecutionError(disposition, stderr_tail || `Executor returned ${disposition}`);
        }
        catch (cause) {
            if (cause instanceof CliExecutionError)
                throw cause;
            throw new CliExecutionError('execution_error', 'Could not execute CLI through the executor', { cause });
        }
        finally {
            clearTimeout(timer);
            abort.abort();
        }
    };
}
