import { spawn } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCliProcess } from '../src/drivers/index.js';
import { resolveCliConfigs } from '../src/http/cli-config.js';

const assets = new URL('../../app/modules/council-host/android/src/main/assets/council-facade/', import.meta.url);
const asset = (name: string) => fileURLToPath(new URL(name, assets));
let dir: string;
let proxy: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'council-login-'));
  proxy = join(dir, 'proxy.mjs');
  writeFileSync(proxy, `
    if (process.env.COUNCIL_EXECUTOR_TOKEN || !process.env.COUNCIL_PROXY_SECRET) process.exit(1);
    process.stdin.resume();
    (await import('node:fs')).writeSync(1, '12345\\n');
  `);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

it('applies the Codex proxy, CA and CLI home, and redacts the proxy secret', async () => {
  const ca = join(dir, 'ca.crt');
  writeFileSync(ca, '');
  const env = {
    ...process.env,
    COUNCIL_CODEX_COMMAND: process.execPath,
    COUNCIL_CODEX_PROXY_SCRIPT: proxy,
    COUNCIL_CLI_HOME: dir,
    COUNCIL_CA_BUNDLE: ca,
    COUNCIL_EXECUTOR_TOKEN: 'executor-fixture',
    NO_PROXY: '*',
  };
  const config = resolveCliConfigs(env).codex;
  const result = await runCliProcess({
    ...config, env, args: ['-e', `
      const { writeSync } = require('node:fs');
      const e = process.env;
      writeSync(1, JSON.stringify([
        e.HTTP_PROXY, e.HTTPS_PROXY, e.http_proxy, e.https_proxy,
        e.SSL_CERT_FILE, e.NODE_EXTRA_CA_CERTS, e.CURL_CA_BUNDLE, e.REQUESTS_CA_BUNDLE,
        e.SSL_CERT_DIR, e.HOME, e.CODEX_HOME, e.COUNCIL_EXECUTOR_TOKEN, e.NO_PROXY,
      ]));
      writeSync(2, e.HTTPS_PROXY);
    `],
  }, '');
  if (!('stdout' in result)) throw result.error;
  const values = JSON.parse(result.stdout);
  expect(values[0]).toMatch(/^http:\/\/council:\[redacted\]@127\.0\.0\.1:\d+$/);
  expect(values.slice(0, 4)).toEqual(Array(4).fill(values[0]));
  expect(values.slice(4)).toEqual([ca, ca, ca, ca, dir, dir, join(dir, '.codex'), null, null]);
  expect(result.stderrTail.trim()).toBe(values[0]);
});

it('accepts opaque Claude authorization URLs and rejects disallowed URLs', async () => {
  const { findClaudeAuthorizationUrl } = await import(asset('claude-login-url.mjs'));
  const url = 'https://claude.ai/oauth/authorize?opaque-token';
  for (const rejected of [
    'https://example.com/oauth/authorize?state=x&client_id=y',
    'https://user@claude.ai/oauth/authorize?state=x&client_id=y',
    'https://@claude.ai/oauth/authorize?opaque-token',
    'https://claude.ai/oauth/token?opaque-token',
  ]) {
    expect(findClaudeAuthorizationUrl(rejected + '\n')).toBeUndefined();
    expect(findClaudeAuthorizationUrl(rejected + '\n' + url + '\n')).toBe(url);
  }
  for (const host of ['claude.ai', 'console.anthropic.com', 'platform.claude.com']) {
    const allowed = `https://${host}/oauth/authorize?opaque-token`;
    expect(findClaudeAuthorizationUrl(allowed + '\n')).toBe(allowed);
  }
});

it('forwards complete stdin lines to the Claude CLI', async () => {
  const { waitForLogin } = await import(asset('login-process.mjs'));
  const input = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    kill: () => child.emit('close', null),
  });
  const forwarded: string[] = [];
  child.stdin.setEncoding('utf8').on('data', line => forwarded.push(line));
  const result = waitForLogin(child, { forwardLines: true, input });
  try {
    input.write('fixture-');
    expect(forwarded).toEqual([]);
    input.write('one\r\nfixture-two\n');
    expect(forwarded).toEqual(['fixture-one\n', 'fixture-two\n']);
  } finally {
    input.end();
    await result;
  }
  expect(await result).toBe(1);
});

it('kills and reaps a SIGTERM-resistant direct login child on timeout', async () => {
  const { waitForLogin } = await import(asset('login-process.mjs'));
  const child = spawn(process.execPath, ['-e', `
    const emit = line => require('node:fs').writeSync(1, line + '\\n');
    process.on('SIGTERM', () => emit('ignored'));
    setInterval(() => {}, 1000);
    emit('ready');
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    await once(child.stdout, 'data');
    const ignored = once(child.stdout, 'data');
    child.kill('SIGTERM');
    expect(String((await ignored)[0]).trim()).toBe('ignored');
    const closed = once(child, 'close');
    expect(await waitForLogin(child, { timeoutMs: 30, input: new PassThrough() })).toBe(124);
    expect(await closed).toEqual([null, 'SIGKILL']);
    expect(() => process.kill(child.pid!, 0)).toThrow(/ESRCH/);
  } finally {
    child.kill('SIGKILL');
  }
});
