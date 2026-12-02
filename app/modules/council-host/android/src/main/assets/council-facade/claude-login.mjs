import { spawn } from 'node:child_process';
import { bundledClaude, startClaudeProxy } from './facade/drivers/claude.js';
import { findClaudeAuthorizationUrl } from './claude-login-url.mjs';
import { waitForLogin } from './login-process.mjs';

try {
  const bundle = bundledClaude(process.env);
  if (!bundle) throw new Error('Claude is unavailable');
  const launcher = await startClaudeProxy(process.env);
  try {
    const child = spawn(bundle.command, [...bundle.args, 'auth', 'login'], {
      env: launcher.env, stdio: ['pipe', 'pipe', 'pipe'],
    });
    let sent = false;
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8').on('data', chunk => {
        if (sent) return;
        pending = (pending + chunk).slice(-16384);
        const url = findClaudeAuthorizationUrl(pending);
        if (url) {
          sent = true;
          process.stdout.write(url + '\n');
        }
      });
    }
    process.exitCode = await waitForLogin(child, { forwardLines: true });
  } finally {
    launcher.stop();
  }
} catch {
  process.exitCode = 1;
}
