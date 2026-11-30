import { createExecutorServer } from './facade/executor/server.js';

const supervisorPid = Number(process.env.COUNCIL_SUPERVISOR_PID);
if (supervisorPid) {
  const checkParent = () => {
    if (process.ppid !== supervisorPid) process.exit(0);
  };
  checkParent();
  setInterval(checkParent, 1000).unref();
}

createExecutorServer().listen(Number(process.env.COUNCIL_EXECUTOR_PORT), '127.0.0.1');
