import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { createCliEnvironment } from '../src/drivers/cli-env.js';

let directory: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'council-cli-env-'));
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

test('creates HOME and CODEX_HOME when the CLI home is missing', () => {
  const home = join(directory, 'home');
  const codexHome = join(home, '.codex');

  const env = createCliEnvironment({ COUNCIL_CLI_HOME: home });

  expect(env.HOME).toBe(home);
  expect(env.CODEX_HOME).toBe(codexHome);
  expect(statSync(home).isDirectory()).toBe(true);
  expect(statSync(codexHome).isDirectory()).toBe(true);
});

test('accepts existing HOME and CODEX_HOME directories', () => {
  const home = join(directory, 'home');
  const codexHome = join(home, '.codex');
  mkdirSync(codexHome, { recursive: true });

  expect(() => createCliEnvironment({ COUNCIL_CLI_HOME: home })).not.toThrow();
});

test.each(['HOME', 'CODEX_HOME'])('propagates mkdir failure for %s', (blocked) => {
  const home = join(directory, 'home');
  const codexHome = join(home, '.codex');
  if (blocked === 'CODEX_HOME') mkdirSync(home);
  writeFileSync(blocked === 'HOME' ? home : codexHome, '');

  expect(() => createCliEnvironment({ COUNCIL_CLI_HOME: home })).toThrow(
    expect.objectContaining({ code: 'EEXIST' }),
  );
});
