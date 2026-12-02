import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { join } from 'node:path';
import { createCliEnvironment } from './cli-env.js';
export function bundledClaude(env) {
    const dir = env.COUNCIL_NATIVE_LIB_DIR;
    if (!dir)
        return;
    const command = join(dir, 'libcouncil_ld_musl.so');
    const binary = join(dir, 'libcouncil_claude.so');
    try {
        for (const path of [command, binary, join(dir, 'libcouncil_libc_musl.so')]) {
            accessSync(path, constants.X_OK);
            if (!statSync(path).isFile())
                return;
        }
        return { command, args: ['--library-path', dir, binary] };
    }
    catch {
        return;
    }
}
export async function startClaudeProxy(parent, timeoutMs = 5000) {
    return startLoginProxy(parent, 'Claude', parent.COUNCIL_CLAUDE_PROXY_SCRIPT, timeoutMs);
}
export async function startCodexProxy(parent, timeoutMs = 5000) {
    const launcher = await startLoginProxy(createCliEnvironment(parent), 'Codex', parent.COUNCIL_CODEX_PROXY_SCRIPT, timeoutMs);
    if (parent.LD_LIBRARY_PATH !== undefined)
        launcher.env.LD_LIBRARY_PATH = parent.LD_LIBRARY_PATH;
    return launcher;
}
async function startLoginProxy(parent, name, script, timeoutMs) {
    if (!script)
        throw new Error(`${name} proxy script is missing`);
    const secret = randomBytes(32).toString('hex');
    const proxyEnv = { ...parent, COUNCIL_PROXY_SECRET: secret };
    delete proxyEnv.COUNCIL_EXECUTOR_TOKEN;
    delete proxyEnv.NODE_OPTIONS;
    const child = spawn(process.execPath, [script], { env: proxyEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin.on('error', () => { });
    const stop = () => {
        child.stdin.destroy();
        child.kill('SIGKILL');
    };
    let port;
    let timer;
    try {
        port = await new Promise((resolve, reject) => {
            const fail = () => reject(new Error(`${name} proxy failed to start`));
            timer = setTimeout(fail, Math.min(timeoutMs, 5000));
            child.once('error', fail);
            child.once('exit', fail);
            let output = '';
            child.stdout.setEncoding('utf8').on('data', (chunk) => {
                output += chunk;
                if (output.length > 6)
                    fail();
                else if (/^[1-9][0-9]{0,4}\n$/.test(output) && Number(output) <= 65535)
                    resolve(output.trim());
            });
        });
    }
    catch (error) {
        stop();
        throw error;
    }
    finally {
        clearTimeout(timer);
    }
    const env = { ...parent };
    for (const key of [
        'CLAUDE_CODE_OAUTH_TOKEN', 'NODE_OPTIONS',
        'BASH_ENV', 'ENV', 'CDPATH', 'PROMPT_COMMAND', 'BROWSER', 'DISPLAY', 'WAYLAND_DISPLAY',
        'COUNCIL_CLAUDE_SETTINGS_JSON', 'COUNCIL_CLAUDE_AUTH', 'COUNCIL_CLAUDE_AGENT_DIR',
        '__COUNCIL_CLAUDE_AGENT_RUN', 'SHELLY_CLAUDE_SETTINGS_JSON', 'SHELLY_CLAUDE_AUTH',
        'SHELLY_CLAUDE_AGENT_DIR', '__SHELLY_CLAUDE_AGENT_RUN', 'COUNCIL_EXECUTOR_TOKEN',
        'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_OAUTH_SCOPES', 'CLAUDE_CONFIG_DIR', 'XDG_CONFIG_HOME', 'LD_LIBRARY_PATH',
        'ALL_PROXY', 'all_proxy', 'NO_PROXY', 'no_proxy', 'COUNCIL_PROXY_SECRET',
    ])
        delete env[key];
    const proxy = `http://council:${secret}@127.0.0.1:${port}`;
    Object.assign(env, {
        HOME: parent.COUNCIL_CLI_HOME ?? parent.HOME,
        PATH: ['/system/bin', parent.PATH].filter(Boolean).join(':'),
        COUNCIL_LD_LIBRARY_PATH: parent.COUNCIL_NATIVE_LIB_DIR,
        HTTPS_PROXY: proxy, HTTP_PROXY: proxy, https_proxy: proxy, http_proxy: proxy,
        DISABLE_AUTOUPDATER: '1',
    });
    if (parent.COUNCIL_CA_BUNDLE) {
        for (const key of ['SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'CURL_CA_BUNDLE', 'REQUESTS_CA_BUNDLE']) {
            env[key] = parent.COUNCIL_CA_BUNDLE;
        }
    }
    return {
        env, stop, redact: (text) => text.replaceAll(secret, '[redacted]'),
        diagnosticRedactions: [secret, Buffer.from('council:' + secret).toString('base64')],
    };
}
