// Asset tree repaired 2026-11-30: facade/http/pairing.js restored to the bundle;
// this comment also advances the asset version stamp so hosts redeploy the tree.
import { writeFileSync } from 'node:fs';
import { createConfiguredHttpServer } from './facade/http/server.js';

// The standalone CLI checks for seat executables before listening.
// The Android host only needs the HTTP factory until seats are delegated.
const supervisorPid = Number(process.env.COUNCIL_SUPERVISOR_PID);
if (supervisorPid) {
  const checkParent = () => {
    if (process.ppid !== supervisorPid) process.exit(0);
  };
  checkParent();
  setInterval(checkParent, 1000).unref();
}

const server = createConfiguredHttpServer();
server.listen(Number(process.env.COUNCIL_HTTP_PORT), process.env.COUNCIL_HTTP_HOST, () => {
  const readyFile = process.env.COUNCIL_READY_FILE;
  if (readyFile) writeFileSync(readyFile, String(process.pid));
});
