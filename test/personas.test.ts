import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, test, vi } from 'vitest';
import { loadPersonaRegistry } from '../src/core/personas.js';

test('loads the seven bundled Nuwa packages with their verification notes', () => {
  const registry = loadPersonaRegistry();

  expect([...registry.keys()]).toEqual([
    'jobs', 'ochiai', 'shimizu', 'kojima', 'narita', 'goroman', 'toyota',
  ]);
  expect(registry.get('jobs')).toMatchObject({
    verification_note: expect.stringContaining('三条件盲評'),
    skill: expect.stringContaining('案例索引'),
    casebook: expect.any(String),
    voice: expect.any(String),
  });
  expect(registry.get('toyota')).toMatchObject({
    blind_spot: expect.stringContaining('コモングラウンド'),
    verification_note: expect.stringContaining('自己検証のみ'),
  });
});

test('reads COUNCIL_PERSONAS_DIR and logs each skipped package without hiding valid seats', () => {
  const directory = mkdtempSync(join(tmpdir(), 'council-personas-test-'));
  const bundledDirectory = fileURLToPath(new URL('../personas/', import.meta.url));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.stubEnv('COUNCIL_PERSONAS_DIR', directory);
    cpSync(bundledDirectory, directory, { recursive: true });
    rmSync(join(directory, 'jobs', 'references', 'casebook.md'));
    writeFileSync(join(directory, 'ochiai', 'SKILL.md'), '');

    const registry = loadPersonaRegistry();

    expect([...registry.keys()]).toEqual(['shimizu', 'kojima', 'narita', 'goroman', 'toyota']);
    expect(log.mock.calls.flat().join(' ')).toContain('jobs');
    expect(log.mock.calls.flat().join(' ')).toContain('ochiai');
  } finally {
    vi.unstubAllEnvs();
    log.mockRestore();
    rmSync(directory, { recursive: true, force: true });
  }
});
