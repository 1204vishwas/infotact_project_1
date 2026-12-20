/**
 * Browser-safe, zero-eval Expression DSL lexer, recursive-descent parser,
 * static validator, and AST evaluator.
 *
 * Supports:
 *   - Numbers, single/double-quoted strings, booleans, null
 *   - Identifiers and nested dot paths (blocks __proto__, constructor, prototype)
 *   - Arithmetic: + - * / % **
 *   - Comparisons: > >= < <= == != === !==
 *   - Logical: && || ! (short-circuiting)
 *   - Ternary: cond ? a : b
 *   - Built-in math & string functions: abs, min, max, round, floor, ceil, sqrt,
 *     pow, clamp, avg, sum, sin, cos, tan, log, exp, len, upper, lower, trim,
 *     contains, startsWith, endsWith, toNumber, coalesce
 */

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_EXPR_LENGTH = 512;
const MAX_DEPTH = 32;
const MAX_NODES = 256;

const BUILTINS = {
  abs: (x) => Math.abs(Number(x)),
  min: (...args) => Math.min(...args.map(Number)),
  max: (...args) => Math.max(...args.map(Number)),
  round: (x, d = 0) => {
    const factor = 10 ** Math.max(0, Math.min(10, Math.trunc(Number(d) || 0)));
    return Math.round(Number(x) * factor) / factor;
  },
  floor: (x) => Math.floor(Number(x)),
  ceil: (x) => Math.ceil(Number(x)),
  sqrt: (x) => Math.sqrt(Number(x)),
  pow: (a, b) => Math.pow(Number(a), Number(b)),
  clamp: (x, lo, hi) => Math.min(Math.max(Number(x), Number(lo)), Number(hi)),
  avg: (...args) => (args.length ? args.reduce((s, v) => s + Number(v), 0) / args.length : 0),
  sum: (...args) => args.reduce((s, v) => s + Number(v), 0),
  sin: (x) => Math.sin(Number(x)),
  cos: (x) => Math.cos(Number(x)),
  tan: (x) => Math.tan(Number(x)),
  log: (x) => Math.log(Number(x)),
  exp: (x) => Math.exp(Number(x)),
  len: (x) => (x == null ? 0 : String(x).length),
  upper: (x) => String(x ?? '').toUpperCase(),
  lower: (x) => String(x ?? '').toLowerCase(),
  trim: (x) => String(x ?? '').trim(),
  contains: (hay, needle) => String(hay ?? '').includes(String(needle ?? '')),
  startsWith: (s, prefix) => String(s ?? '').startsWith(String(prefix ?? '')),
  endsWith: (s, suffix) => String(s ?? '').endsWith(String(suffix ?? '')),
  toNumber: (x, fallback = 0) => {
    const n = Number(x);
    return Number.isFinite(n) ? n : Number(fallback);
  },
  coalesce: (...args) => args.find((a) => a !== null && a !== undefined),
};

const TWO_CHAR_OPS = new Set(['>=', '<=', '==', '!=', '&&', '||', '**']);
const THREE_CHAR_OPS = new Set(['===', '!==']);

export function tokenize(source) {
  const input = String(source ?? '');
  if (input.length > MAX_EXPR_LENGTH) {
    throw new Error(`Expression exceeds ${MAX_EXPR_LENGTH} characters`);
  }

  const tokens = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Number literal
    if (/[0-9]/.test(ch) || (ch === '.' && /[0-9]/.test(input[i + 1] || ''))) {
      let start = i;
      let hasDot = ch === '.';
      i += 1;
      while (i < input.length) {
        const c = input[i];
        if (/[0-9]/.test(c)) {
          i += 1;
        } else if (c === '.' && !hasDot) {
          hasDot = true;
          i += 1;
        } else {
          break;
        }
      }
      if ((input[i] === 'e' || input[i] === 'E')) {
        i += 1;
        if (input[i] === '+' || input[i] === '-') i += 1;
        while (i < input.length && /[0-9]/.test(input[i])) i += 1;
      }
      const raw = input.slice(start, i);
      const val = Number(raw);
      if (!Number.isFinite(val)) throw new Error(`Invalid number literal: ${raw}`);
      tokens.push({ type: 'number', value: val, pos: start });
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let out = '';
      let closed = false;
      while (i < input.length) {
        const c = input[i];
        if (c === '\\') {
          const next = input[i + 1];
          if (next === 'n') out += '\n';
          else if (next === 't') out += '\t';
          else if (next === 'r') out += '\r';
          else if (next === '\\' || next === '"' || next === "'") out += next;
          else throw new Error(`Invalid escape sequence \\${next ?? ''} at position ${i}`);
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        out += c;
        i += 1;
      }
      if (!closed) throw new Error(`Unterminated string literal starting at position ${start}`);
      tokens.push({ type: 'string', value: out, pos: start });
      continue;
    }

    // Identifiers & keywords
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < input.length && /[A-Za-z0-9_$]/.test(input[i])) i += 1;
      const ident = input.slice(start, i);
      if (ident === 'true') tokens.push({ type: 'boolean', value: true, pos: start });
      else if (ident === 'false') tokens.push({ type: 'boolean', value: false, pos: start });
      else if (ident === 'null') tokens.push({ type: 'null', value: null, pos: start });
      else if (ident === 'and') tokens.push({ type: 'op', value: '&&', pos: start });
      else if (ident === 'or') tokens.push({ type: 'op', value: '||', pos: start });
      else if (ident === 'not') tokens.push({ type: 'op', value: '!', pos: start });
      else tokens.push({ type: 'ident', value: ident, pos: start });
      continue;
    }

    // 3-char operators
    const three = input.slice(i, i + 3);
    if (THREE_CHAR_OPS.has(three)) {
      tokens.push({ type: 'op', value: three, pos: i });
      i += 3;
      continue;
    }

    // 2-char operators
    const two = input.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      tokens.push({ type: 'op', value: two, pos: i });
      i += 2;
      continue;
    }

    // Single-char ops & punctuation
    if ('+-*/%><!'.includes(ch)) {
      tokens.push({ type: 'op', value: ch, pos: i });
      i += 1;
      continue;
    }
    if ('(),?.:'.includes(ch)) {
      tokens.push({ type: 'punct', value: ch, pos: i });
      i += 1;
      continue;
    }

    throw new Error(`Unexpected character "${ch}" at position ${i}`);
  }

  tokens.push({ type: 'eof', value: null, pos: input.length });
  return tokens;
}

export function parseExpression(source) {
  const trimmed = String(source ?? '').trim();
  if (!trimmed) throw new Error('Expression cannot be empty');

  const tokens = tokenize(trimmed);
  let idx = 0;
  let nodeCount = 0;

  const peek = () => tokens[idx];
  const consume = () => tokens[idx++];
  const bump = (node) => {
    nodeCount += 1;
    if (nodeCount > MAX_NODES) throw new Error('Expression is too complex');
    return node;
  };

  function parseTernary(depth) {
    if (depth > MAX_DEPTH) throw new Error('Expression nesting depth exceeded');
    const cond = parseOr(depth + 1);
    if (peek().type === 'punct' && peek().value === '?') {
      consume();
      const whenTrue = parseTernary(depth + 1);
      if (!(peek().type === 'punct' && peek().value === ':')) {
        throw new Error('Expected ":" in ternary expression');
      }
      consume();
      const whenFalse = parseTernary(depth + 1);
      return bump({ type: 'ternary', cond, whenTrue, whenFalse });
    }
    return cond;
  }

  function parseOr(depth) {
    let left = parseAnd(depth + 1);
    while (peek().type === 'op' && peek().value === '||') {
      const op = consume().value;
      const right = parseAnd(depth + 1);
      left = bump({ type: 'binary', op, left, right });
    }
    return left;
  }

  function parseAnd(depth) {
    let left = parseEquality(depth + 1);
    while (peek().type === 'op' && peek().value === '&&') {
      const op = consume().value;
      const right = parseEquality(depth + 1);
      left = bump({ type: 'binary', op, left, right });
    }
    return left;
  }

  function parseEquality(depth) {
    let left = parseComparison(depth + 1);
    while (peek().type === 'op' && ['==', '!=', '===', '!=='].includes(peek().value)) {
      const op = consume().value;
      const right = parseComparison(depth + 1);
      left = bump({ type: 'binary', op, left, right });
    }
    return left;
  }

  function parseComparison(depth) {
    let left = parseAdd(depth + 1);
    while (peek().type === 'op' && ['>', '>=', '<', '<='].includes(peek().value)) {
      const op = consume().value;
      const right = parseAdd(depth + 1);
      left = bump({ type: 'binary', op, left, right });
    }
    return left;
  }

  function parseAdd(depth) {
    let left = parseMul(depth + 1);
    while (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = consume().value;
      const right = parseMul(depth + 1);
      left = bump({ type: 'binary', op, left, right });
    }
    return left;
  }

  function parseMul(depth) {
    let left = parsePower(depth + 1);
    while (peek().type === 'op' && ['*', '/', '%'].includes(peek().value)) {
      const op = consume().value;
      const right = parsePower(depth + 1);
      left = bump({ type: 'binary', op, left, right });
    }
    return left;
  }

  function parsePower(depth) {
    const base = parseUnary(depth + 1);
    if (peek().type === 'op' && peek().value === '**') {
      consume();
      const exp = parsePower(depth + 1);
      return bump({ type: 'binary', op: '**', left: base, right: exp });
    }
    return base;
  }

  function parseUnary(depth) {
    if (depth > MAX_DEPTH) throw new Error('Expression nesting depth exceeded');
    if (peek().type === 'op' && (peek().value === '!' || peek().value === '-' || peek().value === '+')) {
      const op = consume().value;
      const arg = parseUnary(depth + 1);
      return bump({ type: 'unary', op, arg });
    }
    return parsePrimary(depth + 1);
  }

  function parsePrimary(depth) {
    const tok = peek();
    if (tok.type === 'number' || tok.type === 'string' || tok.type === 'boolean' || tok.type === 'null') {
      consume();
      return bump({ type: 'literal', value: tok.value });
    }

    if (tok.type === 'punct' && tok.value === '(') {
      consume();
      const inner = parseTernary(depth + 1);
      if (!(peek().type === 'punct' && peek().value === ')')) {
        throw new Error('Missing closing parenthesis ")"');
      }
      consume();
      return inner;
    }

    if (tok.type === 'ident') {
      consume();
      if (BLOCKED_KEYS.has(tok.value)) {
        throw new Error(`Forbidden identifier "${tok.value}"`);
      }

      // Function call
      if (peek().type === 'punct' && peek().value === '(') {
        if (!Object.prototype.hasOwnProperty.call(BUILTINS, tok.value)) {
          throw new Error(`Unknown function "${tok.value}"`);
        }
        consume();
        const args = [];
        if (!(peek().type === 'punct' && peek().value === ')')) {
          while (true) {
            args.push(parseTernary(depth + 1));
            if (peek().type === 'punct' && peek().value === ',') {
              consume();
              continue;
            }
            break;
          }
        }
        if (!(peek().type === 'punct' && peek().value === ')')) {
          throw new Error(`Expected ")" after arguments to ${tok.value}`);
        }
        consume();
        return bump({ type: 'call', name: tok.value, args });
      }

      // Dot-path member access
      const path = [tok.value];
      while (peek().type === 'punct' && peek().value === '.') {
        consume();
        const prop = peek();
        if (prop.type !== 'ident') {
          throw new Error(`Expected property name after "." at position ${prop.pos}`);
        }
        if (BLOCKED_KEYS.has(prop.value)) {
          throw new Error(`Forbidden property "${prop.value}"`);
        }
        consume();
        path.push(prop.value);
      }
      return bump({ type: 'path', path });
    }

    throw new Error(`Unexpected token "${tok.value ?? tok.type}" at position ${tok.pos}`);
  }

  const ast = parseTernary(0);
  if (peek().type !== 'eof') {
    throw new Error(`Unexpected trailing token "${peek().value}" at position ${peek().pos}`);
  }
  return ast;
}

function readSafePath(scope, path) {
  let curr = scope;
  for (const key of path) {
    if (BLOCKED_KEYS.has(key) || curr == null || typeof curr !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(curr, key)) return undefined;
    curr = curr[key];
  }
  return curr;
}

export function evaluateAst(node, scope = {}) {
  switch (node.type) {
    case 'literal':
      return node.value;
    case 'path':
      return readSafePath(scope, node.path);
    case 'unary': {
      const val = evaluateAst(node.arg, scope);
      if (node.op === '!') return !val;
      if (node.op === '-') return -Number(val);
      return +Number(val);
    }
    case 'binary': {
      if (node.op === '&&') return evaluateAst(node.left, scope) && evaluateAst(node.right, scope);
      if (node.op === '||') return evaluateAst(node.left, scope) || evaluateAst(node.right, scope);
      const l = evaluateAst(node.left, scope);
      const r = evaluateAst(node.right, scope);
      switch (node.op) {
        case '+': return (typeof l === 'string' || typeof r === 'string') ? String(l ?? '') + String(r ?? '') : Number(l) + Number(r);
        case '-': return Number(l) - Number(r);
        case '*': return Number(l) * Number(r);
        case '/': return Number(r) === 0 ? NaN : Number(l) / Number(r);
        case '%': return Number(r) === 0 ? NaN : Number(l) % Number(r);
        case '**': return Number(l) ** Number(r);
        case '>': return l > r;
        case '>=': return l >= r;
        case '<': return l < r;
        case '<=': return l <= r;
        case '==': return l == r; // eslint-disable-line eqeqeq
        case '!=': return l != r; // eslint-disable-line eqeqeq
        case '===': return l === r;
        case '!==': return l !== r;
        default: return undefined;
      }
    }
    case 'ternary':
      return evaluateAst(node.cond, scope)
        ? evaluateAst(node.whenTrue, scope)
        : evaluateAst(node.whenFalse, scope);
    case 'call': {
      const fn = BUILTINS[node.name];
      const args = node.args.map((arg) => evaluateAst(arg, scope));
      return fn(...args);
    }
    default:
      throw new Error(`Unsupported AST node type: ${node.type}`);
  }
}

export function collectIdentifiers(node, out = new Set()) {
  if (!node || typeof node !== 'object') return out;
  if (node.type === 'path' && node.path?.length) out.add(node.path.join('.'));
  if (node.left) collectIdentifiers(node.left, out);
  if (node.right) collectIdentifiers(node.right, out);
  if (node.arg) collectIdentifiers(node.arg, out);
  if (node.cond) collectIdentifiers(node.cond, out);
  if (node.whenTrue) collectIdentifiers(node.whenTrue, out);
  if (node.whenFalse) collectIdentifiers(node.whenFalse, out);
  if (Array.isArray(node.args)) node.args.forEach((a) => collectIdentifiers(a, out));
  return out;
}

export function validateExpressionDsl(source) {
  try {
    const ast = parseExpression(source);
    return {
      ok: true,
      ast,
      variables: [...collectIdentifiers(ast)],
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      ast: null,
      variables: [],
      error: err.message,
    };
  }
}

export function evaluateExpressionDsl(source, scope = {}) {
  const ast = parseExpression(source);
  return evaluateAst(ast, scope);
}

export const EXPRESSION_BUILTINS = Object.keys(BUILTINS);
