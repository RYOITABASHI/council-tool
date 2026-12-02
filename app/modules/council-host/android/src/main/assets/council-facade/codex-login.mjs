import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { startCodexProxy } from './facade/drivers/claude.js';
import { waitForLogin } from './login-process.mjs';

try {
  const dir = process.env.COUNCIL_NATIVE_LIB_DIR;
  if (!dir) throw new Error('Codex is unavailable');
  const launcher = await startCodexProxy(process.env);
  try {
    const child = spawn(join(dir, 'libcouncil_codex.so'), [
      '-c', 'cli_auth_credentials_store="file"', 'login', '--device-auth',
    ], { env: launcher.env, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(process.stdout, { end: false });
    child.stderr.pipe(process.stdout, { end: false });
    process.exitCode = await waitForLogin(child);
  } finally {
    launcher.stop();
  }
} catch {
  process.exitCode = 1;
}
