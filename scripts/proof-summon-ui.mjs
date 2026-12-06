// Run after npm run build with node --experimental-transform-types.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import { createConfiguredHttpServer } from '../dist/http/server.js';
import { connectOverStreams } from '../test/http-stream.ts';
import { createMeeting, fetchMeeting, fetchPersonas, fetchRunner, startMeeting } from '../app/src/api.ts';
import { buildMeetingRequest } from '../app/src/personaSelection.ts';

const home = await mkdtemp(join(tmpdir(), 'council-summon-proof-'));
const cli = join(home, 'verification-cli.cjs');
const evidence = join(home, 'synthesis-verified.txt');
await writeFile(cli, `
const fs = require('node:fs');
const assert = require('node:assert/strict');
const prompt = fs.readFileSync(process.argv[2], 'utf8');
const answer = value => fs.writeFileSync(process.argv[3], value);
if (prompt.startsWith('Chair gate.')) {
  answer('{"result":"pass"}');
} else if (prompt.startsWith('Chair synthesis.')) {
  assert.match(prompt, /REAL_SEAT_PROOF/);
  assert.doesNotMatch(prompt, /PERSPECTIVE_PROOF/);
  fs.writeFileSync(${JSON.stringify(evidence)}, 'Real-seat marker present, both perspective markers absent.');
  answer(JSON.stringify({agreements: [], minority_opinions: [], reversal_conditions: [],
    recommendation: null, cited_materials: [], unverified_items: [], missing_records: []}));
} else {
  const seat = /ラウンド: P [/] 席: ([a-z0-9-]+)/.exec(prompt)?.[1];
  answer(seat ? 'PERSPECTIVE_PROOF ' + seat : 'REAL_SEAT_PROOF');
}
`);

const token = randomUUID(); // Generated locally for this isolated facade.
const server = createConfiguredHttpServer({
  COUNCIL_HTTP_TOKEN: token,
  COUNCIL_HOME: home,
  COUNCIL_PRINCIPAL: 'operator',
  COUNCIL_HUMAN_PRINCIPALS: 'operator',
}, {
  // Exchange fixture input and output through files in the isolated directory.
  runCli: async (_config, prompt) => {
    const promptFile = join(home, `prompt-${randomUUID()}.txt`);
    const answerFile = `${promptFile}.answer`;
    await writeFile(promptFile, prompt);
    await promisify(execFile)(process.execPath, [cli, promptFile, answerFile], { timeout: 60_000 });
    return readFile(answerFile, 'utf8');
  },
});

// Carry real HTTP requests over paired streams when the sandbox forbids listening.
const agent = new Agent();
agent.createConnection = () => connectOverStreams(server);
const originalFetch = globalThis.fetch;
globalThis.fetch = (url, options) => new Promise((resolve, reject) => {
  const req = request(url, { ...options, agent }, response => {
    const chunks = [];
    response.on('data', chunk => chunks.push(chunk));
    response.on('error', reject);
    response.on('end', () => resolve(new Response(Buffer.concat(chunks), { status: response.statusCode })));
  });
  req.on('error', reject);
  req.end(options.body);
});

try {
  const base = 'http://127.0.0.1';
  const personas = await fetchPersonas(base, token);
  assert.equal(personas.length, 7);
  assert.ok(personas.every(persona => persona.blind_spot && !Object.hasOwn(persona, 'skill')));

  const reason = 'Compare product focus and the cost of changing assumptions.';
  const payload = buildMeetingRequest('What should a pilot validate first?',
    [{ seat_id: 'codex-1', kind: 'codex-cli' }], ['jobs', 'ochiai'], reason, 'codex-cli');
  assert.ok(payload);
  const { meeting_id } = await createMeeting(base, token, payload);
  await startMeeting(base, token, meeting_id);
  console.log(JSON.stringify({ meeting_id, started: true }));
  const deadline = Date.now() + 180_000;
  let runner;
  do {
    await setTimeout(1000);
    runner = await fetchRunner(base, token, meeting_id);
    assert.notEqual(runner.phase, 'interrupted', JSON.stringify(runner));
  } while (runner.phase !== 'awaiting_approval' && Date.now() < deadline);
  assert.equal(runner.phase, 'awaiting_approval', JSON.stringify(runner));
  const { state } = await fetchMeeting(base, token, meeting_id);

  assert.equal(state.meeting_state, 'AWAITING_APPROVAL', JSON.stringify(state));
  assert.equal(state.persona_selection_reason, reason);
  const contributions = state.perspective_contributions;
  assert.deepEqual(contributions.map(({ persona_id }) => persona_id).sort(), ['jobs', 'ochiai']);
  for (const contribution of contributions) {
    assert.equal(contribution.round, 'P');
    assert.equal(contribution.seat_class, 'perspective');
    assert.match(contribution.body, /PERSPECTIVE_PROOF/);
  }
  console.log(JSON.stringify({
    meeting_id, status: state.meeting_state, persona_selection_reason: reason,
    contributions, synthesis: await readFile(evidence, 'utf8'),
  }, null, 2));
} finally {
  globalThis.fetch = originalFetch;
  agent.destroy();
  await new Promise(resolve => server.close(resolve));
  await rm(home, { recursive: true, force: true });
}
