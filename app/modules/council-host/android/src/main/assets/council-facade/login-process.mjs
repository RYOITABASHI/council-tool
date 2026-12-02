import { createInterface } from 'node:readline';

const loginTimeoutMs = 10 * 60 * 1000;

export async function waitForLogin(child, { forwardLines = false, timeoutMs = loginTimeoutMs, input = process.stdin } = {}) {
  let timedOut = false;
  const stop = () => child.kill('SIGKILL');
  const supervisorPid = Number(process.env.COUNCIL_SUPERVISOR_PID);
  const checkParent = () => {
    if (supervisorPid && process.ppid !== supervisorPid) stop();
  };

  process.once('SIGTERM', stop);
  input.once('end', stop);
  const lines = forwardLines ? createInterface({ input, crlfDelay: Infinity }) : undefined;
  if (lines) {
    child.stdin.on('error', () => { /* The CLI may exit while a code is in flight. */ });
    lines.on('line', line => child.stdin.write(line + '\n'));
  } else {
    input.resume();
  }
  const lifetime = setInterval(checkParent, 1000);
  const timeout = setTimeout(() => {
    timedOut = true;
    stop();
  }, timeoutMs);

  try {
    checkParent();
    if (input.readableEnded) stop();
    const code = await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    return timedOut ? 124 : (code ?? 1);
  } finally {
    process.removeListener('SIGTERM', stop);
    input.removeListener('end', stop);
    clearInterval(lifetime);
    clearTimeout(timeout);
    lines?.close();
    input.pause();
  }
}
