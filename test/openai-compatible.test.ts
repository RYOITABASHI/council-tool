import { expect, test, vi } from 'vitest';
import { createCore } from '../src/core/index.js';
import { CliExecutionError } from '../src/drivers/index.js';
import {
  resolveHttpSeatConfigs, runHttpSeat, runOpenAiCompatible,
} from '../src/drivers/openai-compatible.js';
import type { HttpSeatConfig } from '../src/drivers/openai-compatible.js';
import { HostRunner } from '../src/http/host-runner.js';

const apiConfig: HttpSeatConfig = {
  kind: 'api', baseUrl: 'https://api.example.test/v1', model: 'model-a', apiKey: 'test-key-123',
};
const localConfig: HttpSeatConfig = { kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama-test' };

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

function completion(content: unknown) {
  return jsonResponse({ choices: [{ message: { role: 'assistant', content } }] });
}

test('resolveHttpSeatConfigs returns nothing when no HTTP seat variables are set', () => {
  expect(resolveHttpSeatConfigs({})).toEqual({});
});

test('resolveHttpSeatConfigs reads api and local configs from the environment only', () => {
  const configs = resolveHttpSeatConfigs({
    COUNCIL_API_BASE_URL: 'https://api.example.test/v1/',
    COUNCIL_API_KEY: 'test-key-123',
    COUNCIL_API_MODEL: 'model-a',
    COUNCIL_LOCAL_BASE_URL: 'http://127.0.0.1:11434/v1',
    COUNCIL_LOCAL_MODEL: 'llama-test',
  }, { timeoutMs: 1234, outputLimitBytes: 5678 });
  expect(configs.api).toEqual({
    kind: 'api', baseUrl: 'https://api.example.test/v1', model: 'model-a',
    apiKey: 'test-key-123', timeoutMs: 1234, outputLimitBytes: 5678,
  });
  // Local servers may run without a key: the property is absent, not empty.
  expect(configs.local).toEqual({
    kind: 'local', baseUrl: 'http://127.0.0.1:11434/v1', model: 'llama-test',
    timeoutMs: 1234, outputLimitBytes: 5678,
  });
  expect(configs.local && 'apiKey' in configs.local).toBe(false);
});

test('resolveHttpSeatConfigs rejects a half-configured kind naming the missing variable', () => {
  expect(() => resolveHttpSeatConfigs({ COUNCIL_API_BASE_URL: 'https://api.example.test/v1' }))
    .toThrow('COUNCIL_API_MODEL must be set when COUNCIL_API_BASE_URL is set');
  expect(() => resolveHttpSeatConfigs({ COUNCIL_LOCAL_MODEL: 'llama-test' }))
    .toThrow('COUNCIL_LOCAL_BASE_URL must be set when COUNCIL_LOCAL_MODEL is set');
});

test('runOpenAiCompatible posts the prompt as a single user message and returns the content', async () => {
  const fetchImpl = vi.fn(async () => completion('Seat answer.'));
  await expect(runOpenAiCompatible(apiConfig, 'Prompt text', fetchImpl)).resolves.toBe('Seat answer.');
  expect(fetchImpl).toHaveBeenCalledTimes(1);
  const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
  expect(url).toBe('https://api.example.test/v1/chat/completions');
  expect(init.method).toBe('POST');
  expect(init.headers).toMatchObject({ authorization: 'Bearer test-key-123', 'content-type': 'application/json' });
  expect(JSON.parse(init.body as string)).toEqual({
    model: 'model-a', messages: [{ role: 'user', content: 'Prompt text' }],
  });
});

test('runOpenAiCompatible omits the authorization header when no key is configured', async () => {
  const fetchImpl = vi.fn(async () => completion('Local answer.'));
  await expect(runOpenAiCompatible(localConfig, 'Prompt', fetchImpl)).resolves.toBe('Local answer.');
  const [, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
  expect(init.headers).not.toHaveProperty('authorization');
});

test('runOpenAiCompatible joins text parts of an array content', async () => {
  const fetchImpl = vi.fn(async () => completion([{ type: 'text', text: 'Part one. ' }, { type: 'text', text: 'Part two.' }]));
  await expect(runOpenAiCompatible(localConfig, 'Prompt', fetchImpl)).resolves.toBe('Part one. Part two.');
});

test('runOpenAiCompatible maps an HTTP error to execution_error without leaking the key', async () => {
  // The endpoint echoes the credential back in its error body; the driver
  // must still keep the key out of the error it surfaces.
  const fetchImpl = vi.fn(async () => jsonResponse({ error: { message: 'bad key test-key-123 rejected' } }, 401));
  const error = await runOpenAiCompatible(apiConfig, 'Prompt', fetchImpl).catch(cause => cause);
  expect(error).toBeInstanceOf(CliExecutionError);
  expect(error.disposition).toBe('execution_error');
  expect(error.message).toContain('HTTP 401');
  expect(error.message).not.toContain('test-key-123');
});

test('runOpenAiCompatible maps a network failure to execution_error', async () => {
  const fetchImpl = vi.fn(async () => { throw new Error('connect ECONNREFUSED'); });
  const error = await runOpenAiCompatible(localConfig, 'Prompt', fetchImpl).catch(cause => cause);
  expect(error).toBeInstanceOf(CliExecutionError);
  expect(error.disposition).toBe('execution_error');
});

test('runOpenAiCompatible maps an aborted request past its deadline to execution_timeout', async () => {
  const fetchImpl = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(new Error('aborted')));
  }));
  const error = await runOpenAiCompatible({ ...localConfig, timeoutMs: 50 }, 'Prompt', fetchImpl)
    .catch(cause => cause);
  expect(error).toBeInstanceOf(CliExecutionError);
  expect(error.disposition).toBe('execution_timeout');
});

test('runOpenAiCompatible maps an oversized answer to output_overflow', async () => {
  const fetchImpl = vi.fn(async () => completion('x'.repeat(64)));
  const error = await runOpenAiCompatible({ ...localConfig, outputLimitBytes: 16 }, 'Prompt', fetchImpl)
    .catch(cause => cause);
  expect(error).toBeInstanceOf(CliExecutionError);
  expect(error.disposition).toBe('output_overflow');
});

test.each([
  ['a non-JSON body', new Response('not json', { status: 200 })],
  ['a body without choices', jsonResponse({})],
  ['a body without message content', jsonResponse({ choices: [{ message: { role: 'assistant' } }] })],
])('runOpenAiCompatible maps %s to unparseable_output', async (_label, response) => {
  const fetchImpl = vi.fn(async () => response);
  const error = await runOpenAiCompatible(localConfig, 'Prompt', fetchImpl).catch(cause => cause);
  expect(error).toBeInstanceOf(CliExecutionError);
  expect(error.disposition).toBe('unparseable_output');
});

test('runHttpSeat parses the answer like runCliSeat and submits it', async () => {
  const call = vi.fn(async () => ({ ok: true }));
  const execute = vi.fn(async () => '{"body":"Structured answer.","claims":[{"statement":"S","reversal_condition":"R"}]}');
  await runHttpSeat(
    { meeting_id: 'm1', round: 'R0', seat_id: 'api-seat', prompt: 'Prompt' },
    apiConfig, call, execute,
  );
  expect(call).toHaveBeenCalledWith('council.submit_answer', {
    meeting_id: 'm1', round: 'R0', seat_id: 'api-seat',
    body: 'Structured answer.', claims: [{ statement: 'S', reversal_condition: 'R' }],
  });
});

const principal = 'operator';
const clock = { epoch: 'api-driver-test', now: () => ({ wall: 1_800_000_000_000_000_000n, monotonic: 0n }) };
const synthesis = {
  agreements: [], minority_opinions: [], reversal_conditions: [],
  recommendation: 'Use a pilot.', cited_materials: [], unverified_items: [], missing_records: [],
};

async function apiMeeting() {
  const core = createCore({ isHuman: id => id === principal, clock });
  const { meeting_id } = await core.create_meeting(principal, {
    topic: 'Pilot', chair: { principal }, human_participants: [principal],
    seats: [{ seat_id: 'api-seat', principal, connection: 'api' }],
  });
  return { core, meeting_id };
}

const chairExecute = async (_config: unknown, prompt: string) => {
  if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
  if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
  throw new Error('CLI execute must not be called for an api seat');
};

test('HostRunner refuses an api seat when the kind is not configured', async () => {
  const { core, meeting_id } = await apiMeeting();
  try {
    const runner = new HostRunner(() => core, principal, chairExecute);
    await expect(runner.start(meeting_id)).rejects.toEqual({ code: 'seat_kind_unavailable' });
  } finally {
    core.close();
  }
});

test('HostRunner runs an api seat end to end through the HTTP driver executor', async () => {
  const { core, meeting_id } = await apiMeeting();
  try {
    const httpExecute = vi.fn(async (_config: HttpSeatConfig, _prompt: string) => 'Answer from the api seat.');
    const runner = new HostRunner(() => core, principal, chairExecute, {}, {
      httpConfigs: { api: apiConfig }, httpExecute,
    });
    await runner.start(meeting_id);
    await vi.waitFor(async () => {
      expect((await runner.status(meeting_id)).phase).toBe('awaiting_approval');
    }, { timeout: 10_000 });
    expect(httpExecute).toHaveBeenCalledTimes(2); // R0 and R1
    expect(httpExecute.mock.calls[0][0]).toBe(apiConfig);
    const state = await core.get_state(principal, { meeting_id });
    expect(state.meeting_state).toBe('AWAITING_APPROVAL');
    expect(state.reception_table.filter(row => row.seat_id === 'api-seat' && row.state === 'received'))
      .toHaveLength(2);
  } finally {
    core.close();
  }
});
