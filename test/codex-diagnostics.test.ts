import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { startCodexDiagnostics } from '../src/drivers/codex-diagnostics.js';

test('redacts proxy credentials split across chunks while preserving the other bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'council-codex-redaction-'));
  try {
    const trace = startCodexDiagnostics({ COUNCIL_CODEX_DIAGNOSTICS_DIR: root }, '/work', true)!;
    trace.redactProxyCredentials(['secret', 'BASE+64=']);
    trace.append('stdout', Buffer.from([0xff, 0x00]));
    trace.append('stdout', Buffer.from('sec'));
    trace.append('stdout', Buffer.from('ret after BASE+'));
    trace.append('stdout', Buffer.from('64=\nsec'));
    trace.finish('execution_error', 'exec', 1, null);
    const [directory] = readdirSync(root);
    expect(readFileSync(join(root, directory, 'stdout.log'))).toEqual(Buffer.concat([
      Buffer.from([0xff, 0x00]), Buffer.from('[redacted] after [redacted]\nsec'),
    ]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reports an unavailable diagnostics directory without throwing', () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    const trace = startCodexDiagnostics({ COUNCIL_CODEX_DIAGNOSTICS_DIR: '/dev/null/invalid' }, '/work', false);
    expect(trace).toBeUndefined();
    expect(warn).toHaveBeenCalledWith('Could not initialize Codex diagnostics');
  } finally {
    warn.mockRestore();
  }
});
