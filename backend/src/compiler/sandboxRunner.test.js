import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateScript,
  compileSandboxedScript,
  runScriptInWorker,
} from './sandboxRunner.js';

test('sandboxRunner: validates and executes stateful transform & filtering rules', () => {
  const code = `
    state.seen = (state.seen || 0) + 1;
    if (event.value < 50) return false;
    return { ...event, value: event.value * 2, seen: state.seen };
  `;
  const check = validateScript(code);
  assert.equal(check.ok, true);

  const runner = compileSandboxedScript(code);
  assert.equal(runner.ok, true);

  const r1 = runner.execute({ deviceId: 's1', value: 30 });
  assert.equal(r1.ok, true);
  assert.equal(r1.pass, false);

  const r2 = runner.execute({ deviceId: 's1', value: 60 });
  assert.equal(r2.ok, true);
  assert.equal(r2.pass, true);
  assert.equal(r2.value.value, 120);
  assert.equal(r2.value.seen, 2);

  runner.destroy();
});

test('sandboxRunner: blocks forbidden globals/keywords without false positives in strings', () => {
  assert.equal(validateScript('return process.env.SECRET;').ok, false);
  assert.equal(validateScript('const fs = require("fs"); return fs;').ok, false);
  assert.equal(validateScript('return globalThis;').ok, false);
  assert.equal(validateScript('return event.constructor.constructor("return 1")();').ok, false);
  assert.equal(validateScript('import fs from "node:fs";').ok, false);

  // String literal containing "process" or "require" is allowed
  assert.equal(validateScript('return { note: "process requires inspection" };').ok, true);
});

test('sandboxRunner: enforces CPU timeout on infinite loops and trips circuit breaker', () => {
  const runner = compileSandboxedScript('while (true) {}', {
    timeoutMs: 15,
    maxErrors: 2,
  });
  assert.equal(runner.ok, true);

  const first = runner.execute({ value: 1 });
  assert.equal(first.ok, false);
  assert.match(first.error, /timed out/i);
  assert.equal(first.circuitOpen, false);

  const second = runner.execute({ value: 2 });
  assert.equal(second.ok, false);
  assert.equal(second.circuitOpen, true);

  const third = runner.execute({ value: 3 });
  assert.equal(third.ok, false);
  assert.equal(third.circuitOpen, true);

  runner.resetCircuit();
  assert.equal(runner.getStats().circuitOpen, false);
  runner.destroy();
});

test('sandboxRunner: enforces state byte cap', () => {
  const runner = compileSandboxedScript('state.blob = "x".repeat(5000); return true;', {
    maxStateBytes: 1024,
  });
  const res = runner.execute({ value: 10 });
  assert.equal(res.ok, false);
  assert.match(res.error, /exceeds maximum size/i);
  runner.destroy();
});

test('sandboxRunner: runs script batch cleanly inside isolated Worker Thread', async () => {
  const code = `
    state.total = (state.total || 0) + event.value;
    return { runningTotal: state.total };
  `;
  const result = await runScriptInWorker(
    code,
    [{ value: 10 }, { value: 25 }, { value: 15 }],
    { timeoutMs: 25 }
  );
  assert.equal(result.ok, true);
  assert.equal(result.engine, 'worker-sandbox');
  assert.equal(result.results.length, 3);
  assert.equal(result.results[2].value.runningTotal, 50);
});
