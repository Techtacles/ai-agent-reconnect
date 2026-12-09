// Restarts the agent process when it crashes, after a delay long enough for
// Ably to drop the dead agent from presence (about 15 seconds), so you can see
// the gap from the browser.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const RESTART_DELAY_MS = Number(process.env.RESTART_DELAY_MS ?? 20_000);
const entry = fileURLToPath(new URL('./main.ts', import.meta.url));

function start() {
  // Reuse this process's flags, so the child loads .env and tsx the same way.
  const child = spawn(process.execPath, [...process.execArgv, entry], { stdio: 'inherit' });
  const stop = () => child.kill('SIGINT');
  process.once('SIGINT', stop);

  child.on('exit', (code) => {
    process.off('SIGINT', stop);
    if (code === 1) {
      console.log(`[supervisor] agent crashed, restarting in ${RESTART_DELAY_MS / 1000} seconds`);
      setTimeout(start, RESTART_DELAY_MS);
    } else {
      process.exit(code ?? 0);
    }
  });
}

start();
