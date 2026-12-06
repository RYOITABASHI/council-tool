import { guardStoreLinks, installXattrTestTransport } from './store-test-platform.js';
import { access, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connectOverStreams } from './http-stream.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { systemClock } from '../src/core/clock.js';
import { createCore } from '../src/core/index.js';
import { createConfiguredHttpServer } from '../src/http/server.js';
import { createConfiguredMcpServer } from '../src/mcp/server.js';
import type { Packet } from '../src/packet/index.js';

installXattrTestTransport();
guardStoreLinks();
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const principal = 'host:operator';
const authorization = 'Bearer test-council-token';
const unknownMeeting = '00000000-0000-0000-0000-000000000000';
const httpEnv = {
  COUNCIL_PRINCIPAL: principal,
  COUNCIL_HUMAN_PRINCIPALS: ` other , ${principal} , `,
  COUNCIL_HTTP_TOKEN: 'test-council-token',
};
const createdAt = '2026-01-01T00:00:00.000Z';
const secondCreatedAt = '2026-01-01T00:00:01.000Z';
const updatedAt = '2026-01-01T00:00:02.000Z';
const secondUpdatedAt = '2026-01-01T00:00:03.000Z';
let home: string;
let meetingId: string;
let secondMeetingId: string;
let server: Server;
let client: Client;
let mcp: ReturnType<typeof createConfiguredMcpServer>;
const runCli = vi.fn<(config: { kind: string }, prompt: string) => Promise<string>>();

function getResponse<Body = unknown>(path: string, token?: string, method = 'GET', streamServer?: Server, input?: unknown) {
  const payload = input === undefined ? undefined : JSON.stringify(input);
  return new Promise<{ status: number | undefined; body: Body }>((resolve, reject) => {
    const req = request({
      hostname: '127.0.0.1', path, method,
      createConnection: () => connectOverStreams(streamServer ?? server),
      headers: {
        Connection: 'close',
        ...(token === undefined ? {} : { Authorization: token }),
        ...(payload === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
      },
    }, async response => {
      try {
        let body = '';
        response.setEncoding('utf8');
        for await (const chunk of response) body += chunk;
        resolve({ status: response.statusCode, body: JSON.parse(body) });
      } catch (error) {
        reject(error);
      }
    });
    req.on('error', reject);
    req.end(payload);
  });
}

function clockAt(wall: () => string) {
  return {
    ...systemClock,
    now: () => ({ ...systemClock.now(), wall: BigInt(Date.parse(wall())) * 1_000_000n }),
  };
}

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'council-http-'));
  let wall = createdAt;
  const core = createCore({
    home,
    isHuman: id => id === principal,
    clock: clockAt(() => wall),
  });
  try {
    ({ meeting_id: meetingId } = await core.create_meeting(principal, {
      topic: 'Facade test',
      chair: { principal: 'chair' },
      human_participants: [principal],
      seats: [{
        seat_id: 'reviewer', principal: 'reviewer', connection: 'cli',
        seat_specific_materials: [{ id: 'reviewer_notes' }],
      }],
    }));
    wall = secondCreatedAt;
    ({ meeting_id: secondMeetingId } = await core.create_meeting(principal, {
      topic: 'Another facade meeting',
      chair: { principal: 'chair' },
      human_participants: [principal],
      seats: [{ seat_id: 'observer', principal: 'observer', connection: 'cli' }],
    }));
    wall = updatedAt;
    await core.open_round('chair', { meeting_id: meetingId, round: 'R0' });
    await core.submit_answer('reviewer', {
      meeting_id: meetingId, round: 'R0', seat_id: 'reviewer', body: 'An answer',
    });
  } finally {
    core.close();
  }

  const env = { ...httpEnv, COUNCIL_HOME: home };
  mcp = createConfiguredMcpServer(env);
  client = new Client({ name: 'council-http-test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await mcp.connect(serverTransport);
  await client.connect(clientTransport);

  server = createConfiguredHttpServer(env, { runCli });
});

afterAll(async () => {
  if (server) await new Promise<void>(resolve => server.close(() => resolve()));
  await client?.close();
  await mcp?.close();
  if (home) await rm(home, { recursive: true, force: true });
});

test('serves health without authentication', async () => {
  // This facade's env has no PATH, so neither CLI seat kind resolves.
  expect(await getResponse('/health')).toEqual({
    status: 200, body: { ok: true, cli_seat_kinds: { codex: false, claude: false } },
  });
});

test('reports cached executor health without waiting for the executor', async () => {
  const executorUrl = 'http://127.0.0.1:8791';
  const facade = createConfiguredHttpServer({
    ...httpEnv, COUNCIL_HOME: home, COUNCIL_EXECUTOR_URL: executorUrl,
    COUNCIL_EXECUTOR_TOKEN: 'executor-test', COUNCIL_EXECUTOR_KINDS: 'codex',
    COUNCIL_CODEX_COMMAND: process.execPath, COUNCIL_CLAUDE_COMMAND: process.execPath,
  });
  const health = () => getResponse('/health', undefined, 'GET', facade);
  const available = { status: 200, body: { ok: true, cli_seat_kinds: { codex: true, claude: true } } };
  const unavailable = { status: 200, body: { ok: true, cli_seat_kinds: { codex: false, claude: true } } };
  let now = 0;
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
  let reply!: (response: Response) => void;
  const fetchHealth = vi.fn<(input: URL, options: RequestInit) => Promise<Response>>(
    () => new Promise<Response>(resolve => { reply = resolve; }),
  );
  vi.stubGlobal('fetch', fetchHealth);
  try {
    expect(await health()).toEqual(unavailable);
    expect(await health()).toEqual(unavailable);
    expect(fetchHealth).toHaveBeenCalledTimes(1);
    const [input, options] = fetchHealth.mock.calls[0];
    expect(input.href).toBe(executorUrl + '/health');
    expect(options.headers).toEqual({ authorization: 'Bearer executor-test' });
    reply(Response.json({ ok: true, internal: true, kinds: { codex: true, claude: false } }));
    await vi.waitFor(async () => expect(await health()).toEqual(available));
    expect(fetchHealth).toHaveBeenCalledTimes(1);

    // On expiry a read returns the last report (stale-while-revalidate) while the
    // refresh runs; the refresh's reply then replaces it.
    now += 5000;
    expect(await health()).toEqual(available);
    // A responder that advertises seats without the authenticated marker is unavailable.
    reply(Response.json({ ok: true, kinds: { codex: true, claude: true } }));
    // Let the response body parse and the cache update before expiring it.
    await new Promise(resolve => setImmediate(resolve));
    expect(await health()).toEqual(unavailable);

    for (const body of [{ ok: true, kinds: {} }, { ok: true }]) {
      now += 5000;
      expect(await health()).toEqual(unavailable);
      reply(Response.json(body));
      // Let the response body parse and the cache update before expiring it.
      await new Promise(resolve => setImmediate(resolve));
      expect(await health()).toEqual(unavailable);
    }

    now += 5000;
    fetchHealth.mockRejectedValueOnce(new TypeError('Connection refused'));
    expect(await health()).toEqual(unavailable);
    // Let the rejection land in the cache before reading again.
    await new Promise(resolve => setImmediate(resolve));
    expect(await health()).toEqual(unavailable);
    expect(fetchHealth).toHaveBeenCalledTimes(5);

    now += 5000;
    fetchHealth.mockImplementationOnce((_input, { signal }) => new Promise((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
    }));
    expect(await health()).toEqual(unavailable);
    const timeoutSignal = fetchHealth.mock.calls[5][1].signal;
    await vi.waitFor(() => expect(timeoutSignal?.aborted).toBe(true), { timeout: 2000 });
    expect(await health()).toEqual(unavailable);
    expect(fetchHealth).toHaveBeenCalledTimes(6);
  } finally {
    clock.mockRestore();
    vi.unstubAllGlobals();
    await new Promise<void>(resolve => facade.close(() => resolve()));
  }
});

test('lists both meetings with their current state, newest activity first', async () => {
  const first = {
    meeting_id: meetingId, topic: 'Facade test', meeting_state: 'GATE',
    created_at: createdAt, updated_at: updatedAt, seat_ids: ['reviewer'],
  };
  const second = {
    meeting_id: secondMeetingId, topic: 'Another facade meeting', meeting_state: 'CREATED',
    created_at: secondCreatedAt, updated_at: secondCreatedAt, seat_ids: ['observer'],
  };
  expect(await getResponse('/meetings', authorization)).toEqual({
    status: 200, body: [first, second],
  });

  const core = createCore({ home, isHuman: id => id === principal, clock: clockAt(() => secondUpdatedAt) });
  try {
    await core.update_setup(principal, { meeting_id: secondMeetingId, meeting_timeout: 1000 });
  } finally {
    core.close();
  }
  expect(await getResponse('/meetings', authorization)).toEqual({
    status: 200, body: [{ ...second, updated_at: secondUpdatedAt }, first],
  });
});

test('skips a missing meeting revision even when it is missing at server startup', async () => {
  const manifest = JSON.parse(await readFile(join(home, 'manifest.json'), 'utf8'));
  const revision = join(home, secondMeetingId, `${manifest.meetings[secondMeetingId]}.json`);
  const backup = revision + '.backup';
  await rename(revision, backup);
  let listServer: Server | undefined;
  try {
    listServer = createConfiguredHttpServer({ ...httpEnv, COUNCIL_HOME: home });
    expect(await getResponse('/meetings', authorization, 'GET', listServer)).toEqual({
      status: 200, body: [expect.objectContaining({ meeting_id: meetingId })],
    });
  } finally {
    const openedServer = listServer;
    if (openedServer) await new Promise<void>(resolve => openedServer.close(() => resolve()));
    await rename(backup, revision);
  }
});

test('returns the MCP state payload for a human oversight caller', async () => {
  const state = await client.callTool({
    name: 'council.get_state', arguments: { meeting_id: meetingId },
  });
  expect(state.isError).not.toBe(true);
  expect(state.structuredContent).toHaveProperty('seats.0.seat_specific_materials.0.id', 'reviewer_notes');
  expect(await getResponse(`/meetings/${meetingId}/state`, authorization))
    .toEqual({ status: 200, body: state.structuredContent });
});

test('returns the MCP oversight packet payload with packet state for all packets', async () => {
  const packets = await client.callTool({
    name: 'council.get_packets',
    arguments: { meeting_id: meetingId, view: 'oversight', caller_seat_id: 'human' },
  });
  expect(packets.isError).not.toBe(true);
  expect(packets.structuredContent).toHaveProperty('new_packets.length', 2);
  expect(packets.structuredContent).toHaveProperty('new_packets.1.packet_state.reception', 'received');
  expect(await getResponse(`/meetings/${meetingId}/packets?view=input&caller_seat_id=reviewer`, authorization))
    .toEqual({ status: 200, body: packets.structuredContent });
});

test.each([undefined, 'Bearer wrong-token'])('rejects invalid authorization %s', async token => {
  for (const path of ['/meetings', `/meetings/${meetingId}/state`]) {
    expect(await getResponse(path, token)).toEqual({ status: 401, body: { code: 'unauthorized' } });
  }
});

test.each(['state', 'packets'])('returns the core code for an unknown meeting on /%s', async route => {
  expect(await getResponse(`/meetings/${unknownMeeting}/${route}`, authorization))
    .toEqual({ status: 404, body: { code: 'unauthorized' } });
});

test('requires authentication before routing other paths', async () => {
  expect(await getResponse('/missing')).toEqual({ status: 401, body: { code: 'unauthorized' } });
  expect(await getResponse('/missing', authorization)).toEqual({ status: 404, body: { code: 'not_found' } });
});

test('rejects unsupported methods on read-only routes', async () => {
  expect(await getResponse('/health', undefined, 'POST')).toEqual({ status: 401, body: { code: 'unauthorized' } });
  expect(await getResponse(`/meetings/${meetingId}/state`, authorization, 'POST'))
    .toEqual({ status: 404, body: { code: 'not_found' } });
});

const synthesis = {
  agreements: ['Use a pilot'], minority_opinions: [], reversal_conditions: [],
  recommendation: 'Run a pilot first.', cited_materials: [], unverified_items: [], missing_records: [],
};
const post = <Body = unknown>(path: string, input: unknown = {}) =>
  getResponse<Body>(path, authorization, 'POST', undefined, input);
const get = (path: string) => getResponse(path, authorization);
const getPackets = (path: string) => getResponse<{ new_packets: { packet: Packet }[] }>(`${path}/packets`, authorization);
const codexSeat = { seat_id: 'reviewer', kind: 'codex-cli' };

async function createMeeting(seats = [codexSeat]) {
  const created = await post<{ meeting_id: string }>('/meetings', { topic: 'Should we run a pilot?', seats });
  expect(created).toEqual({ status: 201, body: { meeting_id: expect.any(String) } });
  return `/meetings/${created.body.meeting_id}`;
}

async function waitForPhase(path: string, phase: string) {
  return vi.waitFor(async () => {
    const response = await getResponse<{ detail: string | null }>(`${path}/runner`, authorization);
    expect(response).toEqual({
      status: 200, body: { phase, detail: phase === 'interrupted' ? expect.any(String) : null, updated_at: expect.any(String) },
    });
    return response.body;
  }, { timeout: 10_000 });
}

test.each([undefined, 'Bearer wrong-token'])('requires Bearer auth for every POST with token %j', async token => {
  for (const path of ['/meetings', ...['start', 'resume', 'mention', 'approve'].map(route => `/meetings/${meetingId}/${route}`)]) {
    expect(await getResponse(path, token, 'POST', undefined, {}))
      .toEqual({ status: 401, body: { code: 'unauthorized' } });
  }
  expect(await getResponse(`/meetings/${meetingId}/runner`, token))
    .toEqual({ status: 401, body: { code: 'unauthorized' } });
});

test.each([
  { topic: '', seats: [codexSeat] },
  { topic: 'Topic', seats: [{ seat_id: 'reviewer', kind: 'unknown' }] },
  { topic: 'Topic', seats: [] },
  { topic: 'Topic', seats: [codexSeat, codexSeat] },
])('rejects malformed create payload %j', async body => {
  expect(await post('/meetings', body)).toEqual({ status: 400, body: { code: 'invalid_argument' } });
});

test.each(['api', 'local'])('refuses %s seats with the pinned error', async kind => {
  expect(await post('/meetings', { topic: 'Topic', seats: [{ seat_id: 'reviewer', kind }] }))
    .toEqual({ status: 422, body: { code: 'seat_kind_unavailable' } });
});

test('requires authentication to delete and returns not found for an unknown meeting', async () => {
  const path = await createMeeting();
  expect(await getResponse(path, undefined, 'DELETE')).toEqual({ status: 401, body: { code: 'unauthorized' } });
  expect((await get(`${path}/state`)).status).toBe(200);
  expect(await getResponse(`/meetings/${unknownMeeting}`, authorization, 'DELETE'))
    .toEqual({ status: 404, body: { code: 'not_found' } });
});

test.each(['idle', 'interrupted'])('deletes a meeting with runner phase %s', async phase => {
  const path = await createMeeting();
  const meeting_id = path.split('/').at(-1)!;
  if (phase === 'interrupted') {
    const core = createCore({ home, isHuman: id => id === principal });
    try {
      await core.open_round(principal, { meeting_id, round: 'R0' });
    } finally {
      core.close();
    }
  }
  expect((await get(`${path}/runner`)).body).toMatchObject({ phase });
  expect(await getResponse(path, authorization, 'DELETE')).toEqual({ status: 200, body: { deleted: true } });
  expect((await get(`${path}/state`)).status).toBe(404);
});

test.each([['approve', 'APPROVED'], ['reject', 'REJECTED']])('can %s a pre-existing AWAITING_APPROVAL meeting', async (decision, state) => {
  const core = createCore({ home, isHuman: id => id === principal });
  let meeting_id: string;
  try {
    ({ meeting_id } = await core.create_meeting(principal, {
      topic: 'An externally prepared meeting', chair: { principal: 'chair' }, human_participants: [principal],
      seats: [{ seat_id: 'reviewer', principal: 'reviewer', connection: 'cli' }],
    }));
    for (const round of ['R0', 'R1']) {
      await core.open_round('chair', { meeting_id, round });
      await core.submit_answer('reviewer', { meeting_id, round, seat_id: 'reviewer', body: 'An answer' });
    }
    await core.chair_gate('chair', { meeting_id, result: 'pass' });
    await core.synthesize('chair', { meeting_id, body: synthesis });
  } finally {
    core.close();
  }
  const path = `/meetings/${meeting_id}`;
  expect((await get(`${path}/runner`)).body).toMatchObject({ phase: 'awaiting_approval' });
  expect(await post(`${path}/approve`, { decision })).toEqual({ status: 200, body: { meeting_state: state } });
  expect((await get(`${path}/runner`)).body).toMatchObject({ phase: 'done' });
  expect(await getResponse(path, authorization, 'DELETE')).toEqual({ status: 200, body: { deleted: true } });
  const listed = await getResponse<{ meeting_id: string }[]>('/meetings', authorization);
  expect(listed.status).toBe(200);
  expect(listed.body).not.toContainEqual(expect.objectContaining({ meeting_id }));
  expect((await get(`${path}/state`)).status).toBe(404);
  await expect(access(join(home, meeting_id))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await getResponse(path, authorization, 'DELETE')).toEqual({ status: 404, body: { code: 'not_found' } });

});

test('rejects a mention while a round is open even without a host runner', async () => {
  const path = await createMeeting();
  const core = createCore({ home, isHuman: id => id === principal });
  try {
    await core.open_round(principal, { meeting_id: path.split('/').at(-1), round: 'R0' });
  } finally {
    core.close();
  }
  expect(await post(`${path}/mention`, { seat_id: 'reviewer', text: 'Please elaborate.' }))
    .toEqual({ status: 409, body: { code: 'invalid_state', detail: { meeting_state: 'OPEN' } } });
  expect((await getPackets(path)).body.new_packets).toHaveLength(1);
});

test('starts single-flight and records a directed round and superseding synthesis', async () => {
  runCli.mockReset();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  runCli.mockImplementation(async (_config, prompt) => {
    if (prompt.includes('席: reviewer') && prompt.includes('ラウンド: R0')) await blocked;
    if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
    if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
    return 'A stub seat answer.';
  });
  const path = await createMeeting([codexSeat, { seat_id: 'observer', kind: 'codex-cli' }]);
  expect((await get(`${path}/runner`)).body).toEqual({ phase: 'idle', detail: null, updated_at: expect.any(String) });
  try {
    const starts = await Promise.all([post(`${path}/start`), post(`${path}/start`)]);
    expect(starts).toEqual(expect.arrayContaining([
      { status: 202, body: { runner: { phase: 'running' } } },
      { status: 409, body: { code: 'runner_active' } },
    ]));
    expect(await getResponse(path, authorization, 'DELETE'))
      .toEqual({ status: 409, body: { code: 'runner_active' } });
    expect((await get(`${path}/state`)).body).toMatchObject({ meeting_state: 'OPEN' });
    expect(await getResponse(`${path}/resume`, authorization, 'POST'))
      .toEqual({ status: 409, body: { code: 'runner_active' } });
    expect(await post(`${path}/mention`, { seat_id: 'observer', text: 'Too soon' }))
      .toEqual({ status: 409, body: { code: 'runner_active' } });
  } finally {
    release();
  }
  await waitForPhase(path, 'awaiting_approval');
  expect(runCli.mock.calls.map(([config]) => config.kind)).toEqual(Array(6).fill('codex'));
  const before = (await getPackets(path)).body;
  const first = before.new_packets.find(entry => entry.packet.header.kind === 'synthesis');
  expect(first).toBeDefined();
  runCli.mockClear();
  const text = 'What changes if the budget is cut?';
  expect(await post(`${path}/mention`, { seat_id: 'observer', text })).toEqual({
    status: 202, body: {
      runner: { phase: 'running', detail: null, updated_at: expect.any(String) },
      packet_id: expect.any(String),
    },
  });
  await waitForPhase(path, 'awaiting_approval');
  expect(runCli.mock.calls).toHaveLength(2);
  expect(runCli.mock.calls[0][1]).toContain('ラウンド: R2 / 席: observer');
  expect(runCli.mock.calls[0][1]).toContain(text);
  expect((await get(`${path}/state`)).body).toMatchObject({
    meeting_state: 'AWAITING_APPROVAL',
    reception_table: expect.arrayContaining([
      expect.objectContaining({ round: 'R2', seat_id: 'reviewer', state: 'waived' }),
      expect.objectContaining({ round: 'R2', seat_id: 'observer', state: 'received' }),
    ]),
  });
  const packets = (await getPackets(path)).body;
  expect(packets.new_packets).toEqual(expect.arrayContaining([
    expect.objectContaining({ packet: expect.objectContaining({
      header: expect.objectContaining({ kind: 'note' }), body: { text },
    }), origin: { kind: 'human', principal }, addressee: 'observer' }),
    expect.objectContaining({ packet: first?.packet, packet_state: expect.objectContaining({ version: 'superseded' }) }),
    expect.objectContaining({ packet: expect.objectContaining({
      header: expect.objectContaining({ kind: 'synthesis', supersedes: first?.packet.header.packet_id }),
    }) }),
  ]));
  expect((await post(`${path}/mention`, { seat_id: 'observer', text: 'One more question' })).status).toBe(202);
  await waitForPhase(path, 'awaiting_approval');
  expect((await get(`${path}/state`)).body).toMatchObject({
    round_states: [
      { round: 'R0', phase: 'frozen' }, { round: 'R1', phase: 'frozen' },
      { round: 'R2', phase: 'frozen' }, { round: 'R3', phase: 'frozen' },
    ],
  });
  expect(await post(`${path}/approve`, { decision: 'approve' }))
    .toEqual({ status: 200, body: { meeting_state: 'APPROVED' } });
}, 90_000);

test('returns the packet_id of the note each mention commits, even for identical texts', async () => {
  runCli.mockReset();
  runCli.mockImplementation(async (_config, prompt) => {
    if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
    if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
    return 'A stub seat answer.';
  });
  const path = await createMeeting([codexSeat, { seat_id: 'observer', kind: 'codex-cli' }]);
  expect((await post(`${path}/start`)).status).toBe(202);
  await waitForPhase(path, 'awaiting_approval');
  const noteIds = async () => (await getPackets(path)).body.new_packets
    .filter(entry => entry.packet.header.kind === 'note')
    .map(entry => entry.packet.header.packet_id);
  expect(await noteIds()).toEqual([]);

  const text = 'What changes if the budget is cut?';
  const first = await post<{ packet_id: string }>(`${path}/mention`, { seat_id: 'observer', text });
  expect(first.status).toBe(202);
  expect(first.body).toMatchObject({ runner: { phase: 'running' }, packet_id: expect.any(String) });
  await waitForPhase(path, 'awaiting_approval');
  // The response named the one note this send committed — no re-identification involved.
  expect(await noteIds()).toEqual([first.body.packet_id]);

  const second = await post<{ packet_id: string }>(`${path}/mention`, { seat_id: 'observer', text });
  expect(second.status).toBe(202);
  expect(second.body.packet_id).toEqual(expect.any(String));
  expect(second.body.packet_id).not.toBe(first.body.packet_id);
  await waitForPhase(path, 'awaiting_approval');
  // The identical second text committed a second note, and its response named that one.
  expect(await noteIds()).toEqual([first.body.packet_id, second.body.packet_id]);
}, 90_000);

test('preserves pending approval when the mentioned seat has exhausted its quota', async () => {
  const core = createCore({ home, isHuman: id => id === principal });
  let meeting_id: string;
  try {
    ({ meeting_id } = await core.create_meeting(principal, {
      topic: 'Meeting with a small seat quota', chair: { principal }, human_participants: [principal],
      seats: [{ seat_id: codexSeat.seat_id, principal, connection: 'cli', role: codexSeat.kind, quota: 2 }],
    }));
    for (const round of ['R0', 'R1']) {
      await core.open_round(principal, { meeting_id, round });
      await core.submit_answer(principal, { meeting_id, round, seat_id: codexSeat.seat_id, body: 'An answer' });
    }
    await core.chair_gate(principal, { meeting_id, result: 'pass' });
    await core.synthesize(principal, { meeting_id, body: synthesis });
  } finally {
    core.close();
  }
  const path = `/meetings/${meeting_id}`;
  expect(await post(`${path}/mention`, { seat_id: codexSeat.seat_id, text: 'Can you elaborate?' })).toEqual({
    status: 409, body: { code: 'invalid_state', detail: {
      meeting_state: 'AWAITING_APPROVAL', seat_id: codexSeat.seat_id, quota_exceeded: true,
    } },
  });
  expect((await getPackets(path)).body.new_packets.some(({ packet }) => packet.header.kind === 'note')).toBe(false);
  expect(await post(`${path}/approve`, { decision: 'approve' })).toEqual({ status: 200, body: { meeting_state: 'APPROVED' } });
});

test('runs a directed round from GATE for an optional seat without changing required quorum', async () => {
  const core = createCore({ home, isHuman: id => id === principal });
  let meeting_id: string;
  try {
    ({ meeting_id } = await core.create_meeting(principal, {
      topic: 'Optional seat follow-up', chair: { principal }, human_participants: [principal], quorum: 1,
      seats: [
        { seat_id: 'required', principal, connection: 'cli', role: codexSeat.kind },
        { seat_id: 'optional', principal, connection: 'cli', role: codexSeat.kind, optional: true },
      ],
    }));
    await core.open_round(principal, { meeting_id, round: 'R0' });
    await core.submit_answer(principal, { meeting_id, round: 'R0', seat_id: 'required', body: 'An answer' });
  } finally {
    core.close();
  }
  runCli.mockReset().mockImplementation(async (_config, prompt) =>
    prompt.startsWith('Chair synthesis') ? JSON.stringify(synthesis) : 'An optional answer.');
  const path = `/meetings/${meeting_id}`;
  expect((await post(`${path}/mention`, { seat_id: 'optional', text: 'Your thoughts?' })).status).toBe(202);
  await waitForPhase(path, 'awaiting_approval');
  expect(runCli.mock.calls).toHaveLength(2);
  expect((await getPackets(path)).body.new_packets).toEqual(expect.arrayContaining([
    expect.objectContaining({ packet: expect.objectContaining({
      header: expect.objectContaining({ kind: 'synthesis' }),
      body: expect.objectContaining({ reception_summary: expect.stringContaining('R1: 受領1/2・欠席0・免除1（quorum未達）') }),
    }) }),
  ]));
});

test('a chair gate can open R2 for a designated dispute', async () => {
  runCli.mockReset().mockImplementation(async (_config, prompt) => {
    if (prompt.startsWith('Chair gate')) {
      return JSON.stringify({ result: 'fail', unresolved_points: ['Budget limit'], next_round_scope: ['Estimate a budget limit'] });
    }
    if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
    return 'A stub seat answer about the budget limit.';
  });
  const path = await createMeeting();
  expect((await post(`${path}/start`)).status).toBe(202);
  await waitForPhase(path, 'awaiting_approval');
  expect((await get(`${path}/state`)).body).toMatchObject({
    round_states: [{ round: 'R0', phase: 'frozen' }, { round: 'R1', phase: 'frozen' }, { round: 'R2', phase: 'frozen' }],
  });
});

test.each(['gate', 'synthesis'])('retries malformed chair %s once and reports the interruption', async stage => {
  const prefix = `Chair ${stage}`;
  const malformed = stage === 'gate' ? '{"result":"fail"}' : JSON.stringify({ ...synthesis, missing_records: [false] });
  runCli.mockReset().mockImplementation(async (_config, prompt) => {
    if (prompt.startsWith(prefix)) return malformed;
    if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
    return 'A stub seat answer.';
  });
  const path = await createMeeting();
  expect((await post(`${path}/start`)).status).toBe(202);
  expect((await waitForPhase(path, 'interrupted')).detail).toContain(`invalid_chair_${stage}`);
  expect(runCli.mock.calls.filter(([, prompt]) => prompt.startsWith(prefix))).toHaveLength(2);
  expect((await getPackets(path)).body.new_packets).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ packet: expect.objectContaining({ header: expect.objectContaining({ kind: 'synthesis' }) }) }),
  ]));
});

test.each([undefined, ''])('refuses to start with HTTP token %j', token => {
  expect(() => createConfiguredHttpServer({
    COUNCIL_HOME: home, COUNCIL_PRINCIPAL: principal,
    ...(token === undefined ? {} : { COUNCIL_HTTP_TOKEN: token }),
  })).toThrow('COUNCIL_HTTP_TOKEN must be set');
});

test('threads operator CLI overrides through seat rounds and chair steps', async () => {
  const execute = vi.fn(async (_config: { kind: string }, prompt: string) => {
    if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
    if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
    return 'A stub seat answer.';
  });
  const configured = createConfiguredHttpServer({
    ...httpEnv,
    COUNCIL_HOME: home,
    COUNCIL_CODEX_COMMAND: 'codex_exec',
    COUNCIL_CODEX_ARGS: '--skip-git-repo-check -',
  }, { runCli: execute });

  try {
    const created = await getResponse<{ meeting_id: string }>('/meetings', authorization, 'POST', configured, {
      topic: 'Should we run a pilot?', seats: [codexSeat],
    });
    expect(created.status).toBe(201);
    const path = `/meetings/${created.body.meeting_id}`;
    expect((await getResponse(`${path}/start`, authorization, 'POST', configured, {})).status).toBe(202);
    await vi.waitFor(async () => {
      const { body } = await getResponse(`${path}/runner`, authorization, 'GET', configured);
      expect(body).toMatchObject({ phase: 'awaiting_approval' });
    }, { timeout: 10_000 });

    expect(execute.mock.calls.map(([, prompt]) => prompt)).toEqual(expect.arrayContaining([
      expect.stringContaining('ラウンド: R0 / 席: reviewer'),
      expect.stringMatching(/^Chair gate/),
      expect.stringMatching(/^Chair synthesis/),
    ]));
    for (const [config] of execute.mock.calls) {
      expect(config).toEqual({ kind: 'codex', command: 'codex_exec', args: ['--skip-git-repo-check', '-'] });
    }
  } finally {
    await new Promise<void>(resolve => configured.close(() => resolve()));
  }
});

test('threads bare CLI configs through seat rounds and chair steps', async () => {
  const execute = vi.fn(async (_config: { kind: string }, prompt: string) => {
    if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
    if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
    return 'A stub seat answer.';
  });
  const configured = createConfiguredHttpServer({
    ...httpEnv,
    COUNCIL_HOME: home,
  }, { runCli: execute });

  try {
    const created = await getResponse<{ meeting_id: string }>('/meetings', authorization, 'POST', configured, {
      topic: 'Should we run a pilot?', seats: [codexSeat],
    });
    expect(created.status).toBe(201);
    const path = `/meetings/${created.body.meeting_id}`;
    expect((await getResponse(`${path}/start`, authorization, 'POST', configured, {})).status).toBe(202);
    await vi.waitFor(async () => {
      const { body } = await getResponse(`${path}/runner`, authorization, 'GET', configured);
      expect(body).toMatchObject({ phase: 'awaiting_approval' });
    }, { timeout: 10_000 });

    expect(execute.mock.calls.map(([, prompt]) => prompt)).toEqual(expect.arrayContaining([
      expect.stringContaining('ラウンド: R0 / 席: reviewer'),
      expect.stringMatching(/^Chair gate/),
      expect.stringMatching(/^Chair synthesis/),
    ]));
    for (const [config] of execute.mock.calls) {
      expect(config).toEqual({ kind: 'codex' });
    }
  } finally {
    await new Promise<void>(resolve => configured.close(() => resolve()));
  }
});

test.each(['CREATED', 'AWAITING_APPROVAL', 'APPROVED', 'REJECTED'])('resume rejects %s', async meeting_state => {
  const core = createCore({ home, isHuman: id => id === principal });
  let id: string;
  try {
    ({ meeting_id: id } = await core.create_meeting(principal, {
      topic: 'Resume conflict', chair: { principal },
      seats: [{ seat_id: 'a', principal, connection: 'cli', role: 'codex-cli' }],
    }));
    if (meeting_state !== 'CREATED') {
      for (const round of ['R0', 'R1']) {
        await core.open_round(principal, { meeting_id: id, round });
        await core.submit_answer(principal, { meeting_id: id, round, seat_id: 'a', body: 'Answer' });
      }
      await core.chair_gate(principal, { meeting_id: id, result: 'pass' });
      await core.synthesize(principal, { meeting_id: id, body: synthesis });
      if (meeting_state === 'APPROVED' || meeting_state === 'REJECTED') {
        await core.approve(principal, { meeting_id: id, decision: meeting_state === 'APPROVED' ? 'approve' : 'reject' });
      }
    }
  } finally {
    core.close();
  }
  expect(await getResponse(`/meetings/${id}/resume`, authorization, 'POST')).toEqual({
    status: 409, body: { code: 'invalid_state', detail: { meeting_state } },
  });
});

test('resume uses the same masked response as a state read for an unknown meeting', async () => {
  const path = `/meetings/${unknownMeeting}`;
  const masked = await get(`${path}/state`);
  expect(masked.status).toBe(404);
  expect(await getResponse(`${path}/resume`, authorization, 'POST')).toEqual(masked);
});

test('resume validates pending bindings before invoking any driver', async () => {
  const core = createCore({ home, isHuman: id => id === principal });
  let id: string;
  try {
    ({ meeting_id: id } = await core.create_meeting(principal, {
      topic: 'Driver validation', chair: { principal },
      seats: [
        { seat_id: 'supported', principal, connection: 'cli', role: 'codex-cli' },
        { seat_id: 'unsupported', principal, connection: 'api' },
      ],
    }));
    await core.open_round(principal, { meeting_id: id, round: 'R0' });
  } finally {
    core.close();
  }
  runCli.mockClear();
  const path = `/meetings/${id}`;
  expect(await get(`${path}/runner`)).toMatchObject({ status: 200, body: { phase: 'interrupted' } });
  expect(await getResponse(`${path}/resume`, authorization, 'POST')).toEqual({
    status: 422, body: { code: 'seat_kind_unavailable' },
  });
  expect(runCli).not.toHaveBeenCalled();
});

test('startup reconciliation keeps a stranded meeting ready to resume over HTTP', async () => {
  const path = await createMeeting();
  const core = createCore({ home, isHuman: id => id === principal });
  try {
    await core.open_round(principal, { meeting_id: path.split('/').at(-1), round: 'R0' });
  } finally {
    core.close();
  }
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const execute = vi.fn(async (_config, prompt: string) => {
    if (prompt.includes('ラウンド: R0 / 席: reviewer')) await blocked;
    if (prompt.startsWith('Chair gate')) return '{"result":"pass"}';
    if (prompt.startsWith('Chair synthesis')) return JSON.stringify(synthesis);
    return 'A stub seat answer.';
  });
  const configured = createConfiguredHttpServer({ ...httpEnv, COUNCIL_HOME: home }, { runCli: execute });
  const readRunner = () => getResponse(`${path}/runner`, authorization, 'GET', configured);
  try {
    await configured.reconcile();
    expect(execute).not.toHaveBeenCalled();
    expect(await readRunner()).toMatchObject({ status: 200, body: { phase: 'interrupted' } });
    expect(await getResponse(`${path}/resume`, authorization, 'POST', configured)).toEqual({
      status: 202, body: { runner: { phase: 'running' } },
    });
    const running = await readRunner();
    expect(running.body).toMatchObject({ phase: 'running' });
    await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(1));
    const attempts = execute.mock.calls.length;
    await configured.reconcile();
    expect(execute.mock.calls.length).toBe(attempts);
    expect(await readRunner()).toEqual(running);
    release();
    await vi.waitFor(async () => {
      expect(await readRunner()).toMatchObject({ status: 200, body: { phase: 'awaiting_approval' } });
    }, { timeout: 10_000 });
  } finally {
    release();
    await new Promise<void>(resolve => configured.close(() => resolve()));
  }
});

test('rejects invalid execution bounds when configuring the HTTP server', () => {
  expect(() => createConfiguredHttpServer({ ...httpEnv, COUNCIL_EXECUTION_TIMEOUT_MS: 'abc' }))
    .toThrow('COUNCIL_EXECUTION_TIMEOUT_MS must be a positive integer: "abc"');
});

test('reports CLI seat kind availability on health using the facade env', async () => {
  const bin = await mkdtemp(join(tmpdir(), 'council-health-bin-'));
  const healthHome = await mkdtemp(join(tmpdir(), 'council-health-home-'));
  const { symlink } = await import('node:fs/promises');
  await symlink(process.execPath, join(bin, 'codex'));
  const healthServer = createConfiguredHttpServer({ ...httpEnv, COUNCIL_HOME: healthHome, PATH: bin });
  try {
    expect(await getResponse('/health', undefined, 'GET', healthServer)).toEqual({
      status: 200, body: { ok: true, cli_seat_kinds: { codex: true, claude: false } },
    });
  } finally {
    await new Promise<void>(resolve => healthServer.close(() => resolve()));
    await rm(bin, { recursive: true, force: true });
    await rm(healthHome, { recursive: true, force: true });
  }
});

test('waives an unavailable remote seat and continues to chair approval', async () => {
  const fetchWorker = vi.fn().mockRejectedValue(new TypeError('Connection refused'));
  vi.stubGlobal('fetch', fetchWorker);
  const chair = join(home, 'remote-outage-chair.cjs');
  await writeFile(chair, `
    const fs = require('node:fs');
    const prompt = fs.readFileSync(0, 'utf8');
    const output = prompt.startsWith('Chair gate') ? '{"result":"pass"}' :
      prompt.startsWith('Chair synthesis') ? ${JSON.stringify(JSON.stringify(synthesis))} : 'Local seat answer.';
    fs.writeSync(1, output);
  `);
  const configured = createConfiguredHttpServer({
    ...httpEnv, COUNCIL_HOME: home,
    COUNCIL_EXECUTOR_URL: 'http://127.0.0.1:8791', COUNCIL_EXECUTOR_TOKEN: 'test',
    COUNCIL_EXECUTOR_KINDS: 'claude',
    COUNCIL_CODEX_COMMAND: process.execPath, COUNCIL_CODEX_ARGS: chair,
  });
  try {
    const created = await getResponse<{ meeting_id: string }>('/meetings', authorization, 'POST', configured, {
      topic: 'Remote executor outage', seats: [{ seat_id: 'remote', kind: 'claude-code-cli' }, codexSeat],
    });
    expect(created.status).toBe(201);
    const path = `/meetings/${created.body.meeting_id}`;
    expect((await getResponse(`${path}/start`, authorization, 'POST', configured)).status).toBe(202);
    await vi.waitFor(async () => {
      const { body } = await getResponse(`${path}/runner`, authorization, 'GET', configured);
      expect(body).toMatchObject({ phase: 'awaiting_approval', detail: null });
    }, { timeout: 120_000, interval: 250 });
    expect(fetchWorker).toHaveBeenCalledTimes(2);
    const { body } = await getResponse(`${path}/state`, authorization, 'GET', configured);
    expect(body).toMatchObject({ reception_table: expect.arrayContaining([
      expect.objectContaining({ round: 'R0', seat_id: 'remote', state: 'waived', reason: expect.objectContaining({ code: 'execution_error' }) }),
      expect.objectContaining({ round: 'R1', seat_id: 'remote', state: 'waived', reason: expect.objectContaining({ code: 'execution_error' }) }),
    ]) });
  } finally {
    vi.unstubAllGlobals();
    await new Promise<void>(resolve => configured.close(() => resolve()));
  }
}, 180_000);

test('serves only public persona registry metadata to authorized clients', async () => {
  expect((await getResponse('/personas')).status).toBe(401);
  const { status, body } = await getResponse<Record<string, unknown>[]>('/personas', authorization);
  expect(status).toBe(200);
  expect(body).toHaveLength(7);
  for (const persona of body) {
    expect(persona).toEqual({
      id: expect.any(String), name: expect.any(String), description: expect.any(String),
      tags: expect.any(Array), blind_spot: expect.any(String), verification_note: expect.any(String),
    });
  }
});

const perspectiveSeat = (id: string) => ({
  seat_id: id, kind: 'codex-cli', seat_class: 'perspective', persona_id: id,
});

test('persists the HTTP selection reason and perspective seats across facade instances', async () => {
  const isolatedHome = await mkdtemp(join(tmpdir(), 'council-http-summon-'));
  const env = { ...httpEnv, COUNCIL_HOME: isolatedHome };
  const writer = createConfiguredHttpServer(env);
  const reason = 'Compare adoption and execution blind spots.';
  try {
    const created = await getResponse<{ meeting_id: string }>('/meetings', authorization, 'POST', writer, {
      topic: 'Evaluate the rollout', persona_selection_reason: reason,
      seats: [codexSeat, perspectiveSeat('jobs'), perspectiveSeat('toyota')],
    });
    expect(created.status).toBe(201);
    await new Promise<void>(resolve => writer.close(() => resolve()));
    const reader = createConfiguredHttpServer(env);
    try {
      const list = await getResponse('/meetings', authorization, 'GET', reader);
      expect(list.body).toEqual([expect.objectContaining({
        meeting_id: created.body.meeting_id,
        seat_ids: ['reviewer', 'jobs', 'toyota'],
        real_seat_ids: ['reviewer'],
      })]);
      const state = await getResponse(`/meetings/${created.body.meeting_id}/state`, authorization, 'GET', reader);
      expect(state.status).toBe(200);
      expect(state.body).toMatchObject({
        persona_selection_reason: reason, seats: [
          { seat_id: 'reviewer', seat_class: 'real' },
          { seat_id: 'jobs', seat_class: 'perspective', persona_id: 'jobs' },
          { seat_id: 'toyota', seat_class: 'perspective', persona_id: 'toyota' },
        ],
      });
    } finally {
      await new Promise<void>(resolve => reader.close(() => resolve()));
    }
  } finally {
    await new Promise<void>(resolve => writer.close(() => resolve()));
    await rm(isolatedHome, { recursive: true, force: true });
  }
});

test('rejects an unknown persona, excess perspective seats and malformed selection reasons', async () => {
  for (const seats of [
    [codexSeat, perspectiveSeat('unknown'), perspectiveSeat('jobs')],
    [codexSeat, ...['jobs', 'toyota', 'ochiai', 'narita'].map(perspectiveSeat)],
  ]) {
    expect((await post('/meetings', { topic: 'Topic', seats })).status).toBe(400);
  }
  expect((await post('/meetings', {
    topic: 'Topic', seats: [codexSeat, perspectiveSeat('jobs'), perspectiveSeat('toyota')],
    persona_selection_reason: 123,
  })).status).toBe(400);
});
