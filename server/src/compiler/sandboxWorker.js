import { parentPort, workerData } from 'node:worker_threads';
import { compileSandboxedScript } from './sandboxRunner.js';

const { code, events = [], options = {} } = workerData || {};

const runner = compileSandboxedScript(code, options);
if (!runner.ok) {
  parentPort.postMessage({
    ok: false,
    engine: 'worker-sandbox',
    errors: runner.errors,
    results: [],
  });
} else {
  const results = [];
  for (const evt of events) {
    results.push(runner.execute(evt));
  }
  const stats = runner.getStats();
  runner.destroy();
  parentPort.postMessage({
    ok: true,
    engine: 'worker-sandbox',
    results,
    stats,
  });
}
