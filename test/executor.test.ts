import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, request as httpRequest, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { connectOverStreams } from './http-stream.js';
import { afterEach, expect, test, vi } from 'vitest';
import { createSeatExecutor } from '../src/drivers/remote.js';
import { createExecutorServer } from '../src/executor/server.js';

const url = 'http://127.0.0.1:8791';

function stubExecutor(server: Server, remoteAddress = '127.0.0.1') {
  vi.stubGlobal('fetch', (input: URL | string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    return new Promise<Response>((resolve, reject) => {
      const request = httpRequest({
        path: pathname, method: init?.method,
        createConnection: () => connectOverStreams(server, remoteAddress),
        headers: { ...init?.headers, connection: 'close', 'content-length': Buffer.byteLength(body) },
        ...(init?.signal && { signal: init.signal }),
      }, response => resolve(new Response(Readable.toWeb(response) as ReadableStream<Uint8Array>, {
        status: response.statusCode,
      })));
      request.on('error', reject);
      request.end(body);
    });
  });
}

afterEach(() => vi.unstubAllGlobals());

const token = 'executor-test';
const request = { kind: 'codex', prompt: '{raw answer', timeout_ms: 5000, output_limit_bytes: 64 };

test('routes only selected kinds and sends the authenticated F-E request', async () => {
  const received: unknown[] = [];
  stubExecutor(createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(req.method, req.url, req.headers.authorization, JSON.parse(body));
    res.end(JSON.stringify({ disposition: 'completed', stdout: request.prompt, stderr_tail: '' }));
  }));
  const execute = createSeatExecutor({ COUNCIL_EXECUTOR_URL: url, COUNCIL_EXECUTOR_TOKEN: token, COUNCIL_EXECUTOR_KINDS: 'codex' });
  await expect(execute({ kind: 'codex', command: 'unused', timeoutMs: request.timeout_ms, outputLimitBytes: 64 }, request.prompt))
    .resolves.toBe(request.prompt);
  await expect(execute({ kind: 'claude', command: '/bin/cat', args: [] }, 'local')).resolves.toBe('local');
  expect(received).toEqual(['POST', '/execute', `Bearer ${token}`, request]);
});

test.each([
  ['execution_timeout', JSON.stringify({ disposition: 'execution_timeout', stdout: '', stderr_tail: '' })],
  ['execution_error', '{"unexpected":true}'],
  ['output_overflow', JSON.stringify({ disposition: 'completed', stdout: 'x'.repeat(65), stderr_tail: '' })],
  ['output_overflow', 'x'.repeat(50000)],
])('maps worker replies to %s', async (disposition, body) => {
  stubExecutor(createServer((_req, res) => res.end(body)));
  const execute = createSeatExecutor({ COUNCIL_EXECUTOR_URL: url, COUNCIL_EXECUTOR_TOKEN: token });
  await expect(execute({ kind: 'codex', outputLimitBytes: 64 }, '')).rejects.toMatchObject({ disposition });
});

test('maps a stopped executor to a seat execution error', async () => {
  vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Connection refused')));
  const execute = createSeatExecutor({ COUNCIL_EXECUTOR_URL: url, COUNCIL_EXECUTOR_TOKEN: token });
  await expect(execute({ kind: 'codex' }, '')).rejects.toMatchObject({ disposition: 'execution_error' });
});

test('executor authenticates, validates, and returns unparsed CLI output', async () => {
  expect(() => createExecutorServer({})).toThrow('COUNCIL_EXECUTOR_TOKEN');
  stubExecutor(createExecutorServer({ COUNCIL_EXECUTOR_TOKEN: token, COUNCIL_CODEX_COMMAND: '/bin/cat',
    COUNCIL_CODEX_ARGS: '-' }));
  const post = (body: unknown, authorization = `Bearer ${token}`) =>
    fetch(url + '/execute', { method: 'POST', headers: { authorization }, body: JSON.stringify(body) });
  expect((await fetch(url + '/health')).status).toBe(200);
  expect((await post(request, 'Bearer wrong')).status).toBe(401);
  expect((await post({ ...request, command: '/bin/false' })).status).toBe(400);
  expect((await post({ ...request, timeout_ms: 0 })).status).toBe(400);
  expect(await (await post(request)).json()).toEqual({ disposition: 'completed', stdout: request.prompt, stderr_tail: '' });
  expect(await (await post({ ...request, output_limit_bytes: 1 })).json()).toMatchObject({ disposition: 'output_overflow' });
});

test('executor health uses local command resolution even when remote kinds are declared', async () => {
  stubExecutor(createExecutorServer({
    COUNCIL_EXECUTOR_TOKEN: token, COUNCIL_EXECUTOR_URL: url,
    PATH: '', COUNCIL_CODEX_COMMAND: 'missing-executor-codex',
  }));
  const health = await fetch(url + '/health');
  expect(health.status).toBe(200);
  expect(await health.json()).toEqual({
    ok: true,
    kinds: { codex: false, claude: false },
    last_outcomes: { codex: null, claude: null },
  });
});

test('executor health adds the internal marker only for the correct bearer token', async () => {
  stubExecutor(createExecutorServer({ COUNCIL_EXECUTOR_TOKEN: token, PATH: '' }));
  const health = async (authorization?: string) => (await fetch(url + '/health', {
    headers: authorization ? { authorization } : undefined,
  })).json();
  const publicHealth = {
    ok: true,
    kinds: { codex: false, claude: false },
    last_outcomes: { codex: null, claude: null },
  };
  expect(await health()).toEqual(publicHealth);
  expect(await health('Bearer wrong')).toEqual(publicHealth);
  expect(await health(`Bearer ${token}`)).toEqual({ ...publicHealth, internal: true });
});

test('bundled Codex is resolved by health and execution with the private CLI environment', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'council-codex-'));
  try {
    const binary = join(directory, 'libcouncil_codex.so');
    const ca = join(directory, 'ca-certificates.crt');
    await writeFile(binary, `#!/bin/sh
IFS= read -r prompt
printf '%s\\n' "$HOME" "$CODEX_HOME" "$TMPDIR" "$SSL_CERT_DIR" "$SSL_CERT_FILE" "$NODE_EXTRA_CA_CERTS" "$CURL_CA_BUNDLE" "$REQUESTS_CA_BUNDLE" "\${COUNCIL_EXECUTOR_TOKEN-unset}"
`, { mode: 0o700 });
    await writeFile(ca, '');
    const env = {
      COUNCIL_EXECUTOR_TOKEN: token,
      COUNCIL_NATIVE_LIB_DIR: directory,
      COUNCIL_CLI_HOME: join(directory, 'home'),
      COUNCIL_CA_BUNDLE: ca,
      TMPDIR: directory,
      PATH: '',
    };
    const health = async () => (await (await fetch(url + '/health')).json()).kinds.codex;
    const execute = async () => (await fetch(url + '/execute', {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...request, output_limit_bytes: 4096 }),
    })).json();

    stubExecutor(createExecutorServer(env));
    expect(await health()).toBe(true);
    expect(await execute()).toMatchObject({
      disposition: 'completed',
      stdout: [env.COUNCIL_CLI_HOME, join(env.COUNCIL_CLI_HOME, '.codex'), directory, directory,
        ca, ca, ca, ca, 'unset', ''].join('\n'),
    });

    stubExecutor(createExecutorServer({ ...env, COUNCIL_CODEX_COMMAND: join(directory, 'missing') }));
    expect(await health()).toBe(false);
    expect(await execute()).toMatchObject({ disposition: 'execution_error' });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('executor health records CLI outcomes and restores availability after a successful execution', async () => {
  stubExecutor(createExecutorServer({
    COUNCIL_EXECUTOR_TOKEN: token, COUNCIL_CODEX_COMMAND: process.execPath,
    COUNCIL_CODEX_ARGS: "-e process.exit(require('node:fs').readFileSync(0,'utf8')==='fail'?1:0)",
  }));
  const health = async () => (await fetch(url + '/health')).json();
  const execute = async (prompt: string) => (await fetch(url + '/execute', {
    method: 'POST', headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ ...request, prompt }),
  })).json();
  expect((await health()).kinds.codex).toBe(true);
  for (const [prompt, disposition, available] of [
    ['fail', 'execution_error', false],
    ['success', 'completed', true],
  ] as const) {
    expect(await execute(prompt)).toMatchObject({ disposition });
    const outcome = await health();
    expect(outcome).toEqual({
      ok: true,
      kinds: { codex: available, claude: false },
      last_outcomes: { codex: { disposition, at: expect.any(String) }, claude: null },
    });
    expect(new Date(outcome.last_outcomes.codex.at).toISOString()).toBe(outcome.last_outcomes.codex.at);
  }
});

test('executor enforces timeout and returns only the stderr tail on CLI failure', async () => {
  stubExecutor(createExecutorServer({
    COUNCIL_EXECUTOR_TOKEN: token,
    COUNCIL_CODEX_COMMAND: '/bin/sleep', COUNCIL_CODEX_ARGS: '10',
    COUNCIL_CLAUDE_COMMAND: process.execPath,
    COUNCIL_CLAUDE_ARGS: "-e require('node:fs').writeSync(2,'x'.repeat(5000)+'TAIL');process.exit(1)",
  }));
  const post = async (body: unknown) => (await fetch(url + '/execute', {
    method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body),
  })).json();
  expect(await post({ ...request, timeout_ms: 100 })).toMatchObject({ disposition: 'execution_timeout' });
  expect(await (await fetch(url + '/health')).json()).toMatchObject({
    kinds: { codex: true }, last_outcomes: { codex: { disposition: 'execution_timeout' } },
  });
  expect(await post({ ...request, kind: 'claude' })).toEqual({
    disposition: 'execution_error', stdout: '', stderr_tail: 'x'.repeat(4092) + 'TAIL',
  });
});

test('executor saves a failed Codex trace without exposing full output over HTTP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'council-executor-diagnostics-'));
  try {
    stubExecutor(createExecutorServer({
      COUNCIL_EXECUTOR_TOKEN: token,
      COUNCIL_CODEX_COMMAND: process.execPath,
      COUNCIL_CODEX_ARGS: "-e require('node:fs').writeSync(1,'partial');require('node:fs').writeSync(2,'head'+'x'.repeat(4096));process.exit(17)",
      COUNCIL_CODEX_DIAGNOSTICS_DIR: dir,
    }));
    const response = await fetch(url + '/execute', {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(request),
    });
    expect(await response.json()).toEqual({
      disposition: 'execution_error', stdout: '', stderr_tail: 'x'.repeat(4096),
    });
    expect(await (await fetch(url + '/health')).json()).toMatchObject({
      kinds: { codex: false }, last_outcomes: { codex: { disposition: 'execution_error' } },
    });
    const [trace] = await readdir(dir);
    expect(await readFile(join(dir, trace, 'stdout.log'), 'utf8')).toBe('partial');
    expect(await readFile(join(dir, trace, 'stderr.log'), 'utf8')).toBe('head' + 'x'.repeat(4096));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('executor claim enforces the same request guards as facade pairing', async () => {
  const home = await mkdtemp(join(tmpdir(), 'council-executor-'));
  try {
    const env = { COUNCIL_HOME: home, COUNCIL_EXECUTOR_TOKEN: token, COUNCIL_EXECUTOR_PAIRING_ARM: '1' };
    const post = (path: string, headers: Record<string, string>) =>
      fetch(url + path, { method: 'POST', headers });
    const armed = createExecutorServer(env);
    const local = { host: '127.0.0.1:8791' };

    for (const [remoteAddress, headers] of [
      ['192.0.2.1', local],
      ['127.0.0.1', { host: 'other.example' }],
      ['127.0.0.1', { ...local, origin: 'http://localhost' }],
      ['127.0.0.1', { ...local, 'sec-fetch-site': 'same-origin' }],
    ] as const) {
      stubExecutor(armed, remoteAddress);
      const unknown = await post('/unknown', headers);
      const denied = await post('/pairing/claim', headers);
      expect(denied.status).toBe(unknown.status);
      expect(await denied.json()).toEqual(await unknown.json());
    }

    stubExecutor(createExecutorServer({ ...env, COUNCIL_EXECUTOR_PAIRING_ARM: '0', COUNCIL_PAIRING_ARM: '1' }));
    expect((await post('/pairing/claim', local)).status).toBe(404);
    stubExecutor(armed);
    expect((await post('/pairing/claim', local)).status).toBe(200);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('executor persists a single claim across servers and token rotations', async () => {
  const home = await mkdtemp(join(tmpdir(), 'council-executor-'));
  const env = { COUNCIL_HOME: home, COUNCIL_EXECUTOR_PAIRING_ARM: '1', COUNCIL_EXECUTOR_TOKEN: token };
  function claim(server: Server) {
    stubExecutor(server);
    return fetch(url + '/pairing/claim', { method: 'POST', headers: { host: '127.0.0.1:8791' } });
  }

  try {
    const first = createExecutorServer(env);
    const second = createExecutorServer(env);
    vi.spyOn(first, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 18991 });
    vi.spyOn(second, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 18991 });
    const replies = await Promise.all([claim(first), claim(second)]);
    expect(replies.map(reply => reply.status).sort()).toEqual([200, 404]);
    expect(await replies.find(reply => reply.status === 200)!.json()).toEqual({ baseUrl: 'http://127.0.0.1:18991', token });
    const dir = join(home, 'executor', 'pairing-claimed');
    const records = await readdir(dir);
    expect(records).toHaveLength(1);
    expect(records[0]).not.toContain(token);
    expect(await readFile(join(dir, records[0]), 'utf8')).not.toContain(token);
    expect((await claim(createExecutorServer(env))).status).toBe(404);
    expect((await claim(createExecutorServer({ ...env, COUNCIL_EXECUTOR_TOKEN: 'rotated-token' }))).status).toBe(200);
    expect((await claim(createExecutorServer(env))).status).toBe(404);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
