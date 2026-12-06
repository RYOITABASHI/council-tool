import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fetchPersonas } from '../src/api.ts';
import { buildMeetingRequest, togglePersona } from '../src/personaSelection.ts';

const realSeats = [{ seat_id: 'codex', kind: 'codex-cli' }];

test('picker caps selections at three and allows removing a selected persona at the cap', () => {
  const selected = ['a', 'b', 'c'];
  assert.deepEqual(togglePersona(selected, 'd'), selected);
  assert.deepEqual(togglePersona(selected, 'b'), ['a', 'c']);
  assert.deepEqual(togglePersona(['a'], 'b'), ['a', 'b']);
});

test('compose accepts no perspectives or two to three unique perspectives and requires a real seat', () => {
  const build = (ids, seats = realSeats, runner = 'codex-cli') =>
    buildMeetingRequest('Topic', seats, ids, 'reason', runner);
  assert.deepEqual(build([]), { topic: 'Topic', seats: realSeats });
  assert.equal(build(['a']), undefined);
  assert.equal(build(['a', 'a']), undefined);
  assert.equal(build(['a', 'b', 'c']).seats.length, 4);
  assert.equal(build(['a', 'b', 'c', 'd']), undefined);
  assert.equal(build(['a', 'b'], []), undefined);
  assert.equal(buildMeetingRequest('Topic', realSeats, ['a', 'b'], '', undefined), undefined);
});

test('create payload appends perspective seats and a trimmed optional reason', () => {
  assert.deepEqual(buildMeetingRequest('Topic', realSeats, ['a', 'b'], ' reason ', 'claude-code-cli'), {
    topic: 'Topic',
    seats: [
      ...realSeats,
      { seat_id: 'persona-a', kind: 'claude-code-cli', seat_class: 'perspective', persona_id: 'a' },
      { seat_id: 'persona-b', kind: 'claude-code-cli', seat_class: 'perspective', persona_id: 'b' },
    ],
    persona_selection_reason: 'reason',
  });
  assert.equal('persona_selection_reason' in
    buildMeetingRequest('Topic', realSeats, ['a', 'b'], ' ', 'codex-cli'), false);
});

test('registry client reads display metadata through the authenticated facade path', async t => {
  const person = { id: 'a', name: 'A', description: 'Description', tags: ['tag'], blind_spot: 'Blind spot' };
  let response = [person];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'http://127.0.0.1:8790/personas');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer fixture-token');
    return Response.json(response);
  });
  assert.deepEqual(await fetchPersonas('http://127.0.0.1:8790/', 'fixture-token'), [person]);
  response = [{ ...person, blind_spot: undefined }];
  await assert.rejects(fetchPersonas('http://127.0.0.1:8790/', 'fixture-token'), { kind: 'http' });
});
