import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseExpression,
  analyzeExpression,
  evaluateAst,
  validateExpression,
  ExpressionSyntaxError,
} from './expressionEngine.js';

test('expressionEngine: parses operator precedence and right-associative exponentiation', () => {
  const ast = parseExpression('2 + 3 * 4 ** 2 - 1');
  // 2 + (3 * 16) - 1 = 49
  assert.equal(evaluateAst(ast, {}), 49);

  const rightAssoc = parseExpression('2 ** 3 ** 2');
  // 2 ** (3 ** 2) = 512
  assert.equal(evaluateAst(rightAssoc, {}), 512);
});

test('expressionEngine: supports nested member access, ternary, and short-circuit logic', () => {
  const ast = parseExpression('meta.movingAverage.avg > 70 && value >= 80 ? value * 1.1 : value');
  const analysis = analyzeExpression(ast);
  assert.deepEqual(analysis.params, ['meta.movingAverage.avg', 'value']);
  assert.equal(analysis.wasmCompatible, true);

  assert.ok(
    Math.abs(evaluateAst(ast, { value: 90, meta: { movingAverage: { avg: 75 } } }) - 99) < 1e-9
  );
  assert.equal(
    evaluateAst(ast, { value: 90, meta: { movingAverage: { avg: 60 } } }),
    90
  );
});

test('expressionEngine: supports numeric and string built-in functions', () => {
  assert.equal(evaluateAst(parseExpression('clamp(value, 0, 100)'), { value: 145 }), 100);
  assert.equal(evaluateAst(parseExpression('clamp(value, 0, 100)'), { value: -5 }), 0);
  assert.equal(evaluateAst(parseExpression('lerp(10, 20, 0.25)'), {}), 12.5);
  assert.equal(evaluateAst(parseExpression('round(2.5)'), {}), 3);

  const strAst = parseExpression('startsWith(lower(trim(deviceId)), "turb-") && contains(metric, "temp")');
  const analysis = analyzeExpression(strAst);
  assert.equal(analysis.wasmCompatible, false);
  assert.equal(evaluateAst(strAst, { deviceId: '  TURB-01 ', metric: 'temperature' }), true);
  assert.equal(evaluateAst(strAst, { deviceId: 'pump-01', metric: 'temperature' }), false);
});

test('expressionEngine: blocks prototype-pollution identifiers and properties', () => {
  assert.throws(() => parseExpression('__proto__'), ExpressionSyntaxError);
  assert.throws(() => parseExpression('event.constructor.name'), ExpressionSyntaxError);
  assert.throws(() => parseExpression('obj.prototype'), ExpressionSyntaxError);
});

test('expressionEngine: rejects invalid syntax, unknown functions, and bad arity', () => {
  const empty = validateExpression('   ');
  assert.equal(empty.ok, false);

  const unknownFn = validateExpression('exec("ls")');
  assert.equal(unknownFn.ok, false);
  assert.match(unknownFn.errors[0], /Unknown function/);

  const badArity = validateExpression('clamp(value, 0)');
  assert.equal(badArity.ok, false);
  assert.match(badArity.errors[0], /expects 3 argument/);

  const unterminated = validateExpression('metric == "temp');
  assert.equal(unterminated.ok, false);
});

test('expressionEngine: enforces max AST depth and expression length', () => {
  const tooLong = '1+'.repeat(1200) + '1';
  assert.equal(validateExpression(tooLong).ok, false);

  const tooDeep = '('.repeat(40) + '1' + ')'.repeat(40);
  assert.equal(validateExpression(tooDeep).ok, false);
});
