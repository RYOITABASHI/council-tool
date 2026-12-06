import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as meetingTypes from '../src/types.ts';

test('orders the perspective round after initial answers and before critiques', () => {
  assert.deepEqual(['R2', 'P', 'R1', 'R0'].sort(meetingTypes.compareRounds), ['R0', 'P', 'R1', 'R2']);
});

test('counts legacy and explicitly real seats while excluding perspectives and critics', () => {
  assert.deepEqual(meetingTypes.realSeatIds([
    { seat_id: 'legacy' },
    { seat_id: 'reviewer', seat_class: 'real' },
    { seat_id: 'lens', seat_class: 'perspective', persona_id: 'persona' },
    { seat_id: 'inferred', persona_id: 'persona' },
    { seat_id: 'critic', seat_class: 'critic' },
  ]), ['legacy', 'reviewer']);
});
