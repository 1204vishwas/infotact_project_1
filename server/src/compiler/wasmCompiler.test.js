import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileExpression,
  clearWasmCache,
  getWasmCacheStats,
} from './wasmCompiler.js';

function assertClose(actual, expected, eps = 1e-9, label = '') {
  if (Number.isNaN(expected)) {
    assert.ok(Number.isNaN(actual), `${label}: expected NaN, got ${actual}`);
    return;
  }
  assert.ok(
    Math.abs(actual - expected) <= eps,
    `${label}: expected ${expected}, got ${actual}`
  );
}

test('wasmCompiler: compiles pure numeric/boolean expressions to real WASM bytecode', () => {
  clearWasmCache();
  const compiled = compileExpression('value > 80 && delta > 5 ? value * 1.15 : value * 0.95');
  assert.equal(compiled.ok, true);
  assert.equal(compiled.engine, 'wasm');
  assert.ok(compiled.wasmBytes > 50);
  assert.deepEqual(compiled.params, ['value', 'delta']);
  assert.equal(compiled.imports.length, 0); // zero imports for pure opcodes
  assert.equal(getWasmCacheStats().size, 1);

  assertClose(compiled.evaluate({ value: 100, delta: 10 }), 115);
  assertClose(compiled.evaluate({ value: 100, delta: 2 }), 95);
  assertClose(compiled.evaluate({ value: 50, delta: 10 }), 47.5);
});

test('wasmCompiler: matches AST evaluator strictly across math ops, comparisons, and logic', () => {
  const expressions = [
    '(a + b) * (a - b) / (abs(b) + 1)',
    'a % b',
    'a ** 2 + sqrt(abs(b))',
    'min(a, b, 50) + max(a, b, -10)',
    'clamp(a * 1.5, 0, 100)',
    'lerp(a, b, 0.3)',
    'floor(a / 3) + ceil(b / 3) + round(a / 2) + trunc(-a / 3)',
    'sign(a - b) + isnan(0 / 0) + isfinite(a)',
    'exp(a * 0.01) + log(abs(b) + 1) + sin(a) + cos(b)',
    '!(a < b) && (a >= 0 || b != 0)',
    'a > b ? a : b',
    'a && b',
    'a || b',
  ];

  const samples = [
    { a: 12.5, b: 4.2 },
    { a: -7.5, b: 3.1 },
    { a: 0, b: 9.7 },
    { a: 100.3, b: 100.3 },
    { a: 0, b: 0 },
  ];

  for (const expr of expressions) {
    const wasm = compileExpression(expr);
    const ast = compileExpression(expr, { forceAst: true });
    assert.equal(wasm.engine, 'wasm', `Expected WASM for: ${expr}`);
    assert.equal(ast.engine, 'ast');

    for (const s of samples) {
      const wVal = wasm.evaluate(s);
      const aVal = Number(ast.evaluate(s));
      assertClose(wVal, aVal, 1e-8, `${expr} on ${JSON.stringify(s)}`);
    }
  }
});

test('wasmCompiler: NaN is treated as falsy just like JavaScript', () => {
  const compiled = compileExpression('x ? 10 : 20');
  assert.equal(compiled.engine, 'wasm');
  assert.equal(compiled.evaluate({ x: Number.NaN }), 20);
  assert.equal(compiled.evaluate({ x: 0 }), 20);
  assert.equal(compiled.evaluate({ x: -1 }), 10);
});

test('wasmCompiler: evalBatch matches scalar evaluation across Float64Array buffers', () => {
  const compiled = compileExpression('clamp((temp - 20) * 1.8 + pressure * 0.05, 0, 200)');
  assert.equal(compiled.engine, 'wasm');

  const n = 2000;
  const flat = new Float64Array(n * 2);
  const events = new Array(n);
  for (let i = 0; i < n; i += 1) {
    const temp = 10 + (i % 120);
    const pressure = 50 + (i % 80) * 3;
    flat[i * 2] = temp;
    flat[i * 2 + 1] = pressure;
    events[i] = { temp, pressure };
  }

  const batchOut = compiled.evaluateBatch(flat, n);
  assert.equal(batchOut.length, n);
  for (let i = 0; i < n; i += 1) {
    assertClose(batchOut[i], compiled.evaluate(events[i]), 1e-9, `row ${i}`);
  }
});

test('wasmCompiler: transparently falls back to safe AST evaluator for string expressions', () => {
  const compiled = compileExpression('contains(deviceId, "turbine") && value > 80');
  assert.equal(compiled.engine, 'ast');
  assert.equal(compiled.wasmBytes, 0);
  assert.equal(compiled.evaluate({ deviceId: 'turbine-01', value: 95 }), true);
  assert.equal(compiled.evaluate({ deviceId: 'pump-01', value: 95 }), false);
});
