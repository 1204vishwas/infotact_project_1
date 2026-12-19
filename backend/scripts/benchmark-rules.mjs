import { performance } from 'node:perf_hooks';
import { compileExpression } from '../src/compiler/wasmCompiler.js';
import { compileSandboxedScript } from '../src/compiler/sandboxRunner.js';

const ITERATIONS = Number(process.argv[2]) || 200_000;
const EXPRESSION = 'value > 80 && delta > 5 ? clamp(value * 1.15 + sqrt(abs(delta)), 0, 200) : value * 0.95';
const SCRIPT = `
  if (event.value > 80 && event.delta > 5) {
    const v = event.value * 1.15 + Math.sqrt(Math.abs(event.delta));
    return Math.min(Math.max(v, 0), 200);
  }
  return event.value * 0.95;
`;

const wasm = compileExpression(EXPRESSION);
const ast = compileExpression(EXPRESSION, { forceAst: true });
const sandbox = compileSandboxedScript(SCRIPT, { timeoutMs: 50 });

const flat = new Float64Array(ITERATIONS * 2);
const events = new Array(ITERATIONS);
for (let i = 0; i < ITERATIONS; i += 1) {
  const value = 40 + (i % 80);
  const delta = (i % 20) - 5;
  flat[i * 2] = value;
  flat[i * 2 + 1] = delta;
  events[i] = { value, delta };
}

function fmt(label, ms, count) {
  const ops = Math.round(count / (Math.max(ms, 0.001) / 1000));
  const ns = ((ms * 1e6) / count).toFixed(1);
  console.log(`${label.padEnd(28)} ${ms.toFixed(2).padStart(9)} ms | ${ops.toLocaleString().padStart(14)} ops/sec | ${ns.padStart(9)} ns/event`);
}

console.log(`\nNexusFlow Dynamic Rule Engine Benchmark`);
console.log(`Expression: ${EXPRESSION}`);
console.log(`WASM module size: ${wasm.wasmBytes} bytes | Imports: ${wasm.imports.length} | Iterations: ${ITERATIONS.toLocaleString()}\n`);

// Warmup
const warmOut = new Float64Array(1000);
wasm.evaluateBatch(flat.subarray(0, 2000), 1000, warmOut);
for (let i = 0; i < 1000; i += 1) {
  wasm.evaluate(events[i]);
  ast.evaluate(events[i]);
}

// 1. WASM Batch (linear memory)
const outBuf = new Float64Array(ITERATIONS);
const t0 = performance.now();
wasm.evaluateBatch(flat, ITERATIONS, outBuf);
const wasmBatchMs = performance.now() - t0;
fmt('WASM Batch (linear memory)', wasmBatchMs, ITERATIONS);

// 2. WASM Scalar (direct JS -> WASM)
let sink1 = 0;
const t1 = performance.now();
for (let i = 0; i < ITERATIONS; i += 1) {
  sink1 += wasm.evaluate(events[i]);
}
const wasmScalarMs = performance.now() - t1;
fmt('WASM Scalar (per-event)', wasmScalarMs, ITERATIONS);

// 3. Safe AST Evaluator
let sink2 = 0;
const t2 = performance.now();
for (let i = 0; i < ITERATIONS; i += 1) {
  sink2 += Number(ast.evaluate(events[i]));
}
const astMs = performance.now() - t2;
fmt('Safe AST Interpreter', astMs, ITERATIONS);

// 4. Isolated node:vm Sandbox (smaller sample because JSON boundary + timeout guard)
const vmCount = Math.min(ITERATIONS, 25_000);
let sink3 = 0;
const t3 = performance.now();
for (let i = 0; i < vmCount; i += 1) {
  const res = sandbox.execute(events[i]);
  if (res.ok && res.pass) sink3 += res.value.value;
}
const vmMs = performance.now() - t3;
fmt(`VM Sandbox (${vmCount.toLocaleString()} evts)`, vmMs, vmCount);

sandbox.destroy();

const speedup = (astMs / Math.max(wasmBatchMs, 0.001)).toFixed(2);
const parityDelta = Math.abs(sink1 - sink2).toFixed(6);
console.log(`\nWASM Batch vs AST speedup: ${speedup}x | Checksum delta (WASM vs AST): ${parityDelta} | VM sample sum: ${sink3.toFixed(0)}\n`);
