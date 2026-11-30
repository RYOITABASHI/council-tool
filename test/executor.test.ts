import { createServer, request as httpRequest, type Server } from 'node:http';
import { Readable } from 'node:stream';
import { connectOverStreams } from './http-stream.js';
import { afterEach, expect, test, vi } from 'vitest';
import { createSeatExecutor } from '../src/drivers/remote.js';
import { createExecutorServer } from '../src/executor/server.js';

const url = 'http://127.0.0.1:8791';

function stubExecutor(server: Server) {
  vi.stubGlobal('fetch', (input: URL | string, init?: RequestInit) => {
    const { pathname } = new URL(input);
    const body = typeof init?.body === 'string' ? init.body : '';
    return new Promise<Response>((resolve, reject) => {
      const request = httpRequest({
        path: pathname, method: init?.method,
        createConnection: () => connectOverStreams(server),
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
const request = { kind: 'codex', prompt: '{raw answer', timeout_ms: 1000, output_limit_bytes: 64 };

test('routes only selected kinds and sends the authenticated F-E request', async () => {
  const received: unknown[] = [];
  stubExecutor(createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    received.push(req.method, req.url, req.headers.authorization, JSON.parse(body));
    res.end(JSON.stringify({ disposition: 'completed', stdout: request.prompt, stderr_tail: '' }));
  }));
  const execute = createSeatExecutor({ COUNCIL_EXECUTOR_URL: url, COUNCIL_EXECUTOR_TOKEN: token, COUNCIL_EXECUTOR_KINDS: 'codex' });
  await expect(execute({ kind: 'codex', command: 'unused', timeoutMs: 1000, outputLimitBytes: 64 }, request.prompt))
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
  expect(await post({ ...request, kind: 'claude' })).toEqual({
    disposition: 'execution_error', stdout: '', stderr_tail: 'x'.repeat(4092) + 'TAIL',
  });
});
