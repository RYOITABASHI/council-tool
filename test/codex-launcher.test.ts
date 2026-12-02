import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { runCliProcess } from '../src/drivers/index.js';
import { resolveCliConfigs } from '../src/http/cli-config.js';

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
