import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
function chmodBestEffort(path, mode) {
    try {
        chmodSync(path, mode);
    }
    catch { /* Best effort. */ }
}
export function startCodexDiagnostics(env, cwd, proxy) {
    const home = env.CODEX_HOME;
    // Android passes its private CLI home to the executor. Enable capture only
    // when the operator has provisioned the app's external diagnostics directory.
    const android = /^\/data\/(?:user\/(\d+)|data)\/([\w.]+)\/no_backup\/council-cli-home$/.exec(env.COUNCIL_CLI_HOME ?? '');
    const external = android && join('/storage/emulated', android[1] ?? '0', 'Android/data', android[2], 'files/codex-diagnostics');
    const privateDirectory = android && join(env.COUNCIL_CLI_HOME, 'codex-diagnostics');
    const root = env.COUNCIL_CODEX_DIAGNOSTICS_DIR ||
        [external, privateDirectory].find(path => path && existsSync(path));
    if (!root)
        return;
    const pending = { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    const streams = ['stdout', 'stderr'];
    let directory;
    let workingDirectory;
    try {
        workingDirectory = resolve(cwd ?? '.');
        directory = mkdtempSync(join(root, 'run-'));
        chmodBestEffort(directory, 0o755);
        for (const stream of streams)
            writeFileSync(join(directory, stream + '.log'), '', { mode: 0o600 });
    }
    catch {
        if (directory) {
            try {
                rmSync(directory, { recursive: true, force: true });
            }
            catch { /* Best effort. */ }
        }
        console.warn('Could not initialize Codex diagnostics');
        return;
    }
    const traceDirectory = directory;
    const authFilePresent = !!home && existsSync(join(home, 'auth.json'));
    const configFilePresent = !!home && existsSync(join(home, 'config.toml'));
    const caFilePresent = !!env.SSL_CERT_FILE && existsSync(env.SSL_CERT_FILE);
    let pattern;
    let overlap = 0;
    let incomplete = false;
    function append(stream, chunk, flush = false) {
        try {
            if (pattern) {
                // latin1 preserves every byte. Keep enough of the suffix to recognize
                // a credential split across data events without changing other bytes.
                const text = Buffer.concat([pending[stream], chunk]).toString('latin1');
                let consumed = Math.max(0, text.length - (flush ? 0 : overlap));
                let cursor = 0;
                let output = '';
                for (const match of text.matchAll(pattern)) {
                    if (match.index >= consumed)
                        break;
                    output += text.slice(cursor, match.index) + '[redacted]';
                    cursor = match.index + match[0].length;
                    consumed = Math.max(consumed, cursor);
                }
                chunk = Buffer.from(output + text.slice(cursor, consumed), 'latin1');
                pending[stream] = Buffer.from(text.slice(consumed), 'latin1');
            }
            if (chunk.length)
                writeFileSync(join(traceDirectory, stream + '.log'), chunk, { flag: 'a', mode: 0o600 });
        }
        catch {
            incomplete = true;
        }
    }
    return {
        append,
        redactProxyCredentials(tokens) {
            // Both encodings supplied by the launcher use literal alphanumeric/base64 characters.
            pattern = new RegExp(tokens.map(token => token.replace(/[+]/g, '\\+')).join('|'), 'g');
            overlap = Math.max(...tokens.map(token => token.length)) - 1;
        },
        finish(disposition, phase, exitCode, signal, streamsClosed = true) {
            try {
                if (disposition === 'completed') {
                    rmSync(traceDirectory, { recursive: true, force: true });
                    return;
                }
                for (const stream of streams) {
                    append(stream, Buffer.alloc(0), true);
                    chmodBestEffort(join(traceDirectory, stream + '.log'), 0o644);
                }
                const statusPath = join(traceDirectory, 'status.json');
                writeFileSync(statusPath, JSON.stringify({
                    at: new Date().toISOString(), disposition, phase, exitCode, signal, cwd: workingDirectory, proxy,
                    authFilePresent, configFilePresent, caFilePresent,
                    incomplete: incomplete || !streamsClosed,
                }, null, 2) + '\n', { mode: 0o600 });
                chmodBestEffort(statusPath, 0o644);
                if (incomplete || !streamsClosed)
                    console.warn('Codex diagnostic stream capture is incomplete');
            }
            catch {
                console.warn('Could not finalize Codex diagnostics');
            }
        },
    };
}
