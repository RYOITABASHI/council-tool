import { spawn } from 'node:child_process';
import { bundledClaude, startClaudeProxy } from './facade/drivers/claude.js';

try {
  const bundle = bundledClaude(process.env);
  if (!bundle) throw new Error('Claude is unavailable');
  const launcher = await startClaudeProxy(process.env);
  try {
    const child = spawn(bundle.command, [...bundle.args, 'auth', 'login'], {
      env: launcher.env, stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stop = () => child.kill('SIGKILL');
    process.stdin.resume();
    process.stdin.once('end', stop);
    process.once('SIGTERM', stop);
    const supervisorPid = Number(process.env.COUNCIL_SUPERVISOR_PID);
    const lifetime = setInterval(() => {
      if (supervisorPid && process.ppid !== supervisorPid) stop();
    }, 1000);
    const timeout = setTimeout(stop, 10 * 60 * 1000);
    let sent = false;
    for (const stream of [child.stdout, child.stderr]) {
      let pending = '';
      stream.setEncoding('utf8').on('data', chunk => {
        if (sent) return;
        pending = (pending + chunk).slice(-16384);
        for (const match of pending.matchAll(/https:\/\/[^\s"'<>\x1b]+(?=\s|\x1b)/g)) {
          try {
            const url = new URL(match[0]);
            if (['https://claude.ai', 'https://console.anthropic.com', 'https://platform.claude.com'].includes(url.origin) &&
                !url.username && !url.password && url.pathname === '/oauth/authorize' &&
                url.searchParams.has('state') && url.searchParams.has('client_id')) {
              sent = true;
              process.stdout.write(url.href + '\n');
              break;
            }
          } catch { /* Ignore non-URL output. */ }
        }
      });
    }
    try {
      process.exitCode = await new Promise((resolve, reject) => {
        child.once('error', reject);
        child.once('close', code => resolve(code ?? 1));
      });
    } finally {
      clearInterval(lifetime);
      clearTimeout(timeout);
      process.stdin.pause();
    }
  } finally {
    launcher.stop();
  }
} catch {
  process.exitCode = 1;
}
