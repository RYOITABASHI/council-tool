import assert from 'node:assert/strict';;
import { test } from 'node:test';;
import { createNavigationGate } from '../src/navigationGate.ts';;

test('defers navigation and replays it in order when ready', () => {
  const gate = createNavigationGate();;
  const calls = [];;
  gate.run(() => calls.push('settings'));;
  gate.run(() => calls.push('meeting'));;

  assert.deepEqual(calls, []);;
  gate.setReady(true);;
  assert.deepEqual(calls, ['settings', 'meeting']);;
  gate.setReady(true);;
  assert.deepEqual(calls, ['settings', 'meeting']);;
});

test('runs ready navigation synchronously', () => {
  const gate = createNavigationGate();;
  const calls = [];;
  gate.setReady(true);;
  gate.run(() => calls.push('settings'));;
  assert.deepEqual(calls, ['settings']);;
});

test('defers navigation again between root mounts', () => {
  const gate = createNavigationGate();;
  const calls = [];;
  gate.setReady(true);;
  gate.run(() => calls.push('before remount'));;
  gate.setReady(false);;
  gate.run(() => calls.push('after remount'));;

  assert.deepEqual(calls, ['before remount']);;
  gate.setReady(true);;
  assert.deepEqual(calls, ['before remount', 'after remount']);;
});
