/**
 * Safe, zero-dependency Expression DSL: lexer, recursive-descent parser,
 * static AST analyzer, and sandboxed AST interpreter.
 *
 * Never uses eval() or new Function(). Blocks prototype-pollution keys and
 * enforces strict length/depth/node limits before evaluation or WASM codegen.
 */

export const MAX_EXPRESSION_LENGTH = 2048;
export const MAX_AST_DEPTH = 32;
export const MAX_AST_NODES = 256;

const BLOCKED_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

// Function arity specs: [minArgs, maxArgs]
export const WASM_MATH_FUNCTIONS = new Map([
  ['abs', [1, 1]],
  ['sqrt', [1, 1]],
  ['floor', [1, 1]],
  ['ceil', [1, 1]],
  ['round', [1, 1]],
  ['trunc', [1, 1]],
  ['isnan', [1, 1]],
  ['isfinite', [1, 1]],
  ['sign', [1, 1]],
  ['exp', [1, 1]],
  ['log', [1, 1]],
  ['sin', [1, 1]],
  ['cos', [1, 1]],
  ['tan', [1, 1]],
  ['min', [2, 8]],
  ['max', [2, 8]],
  ['pow', [2, 2]],
  ['clamp', [3, 3]],
  ['lerp', [3, 3]],
]);

export const GENERAL_FUNCTIONS = new Map([
  ['lower', [1, 1]],
  ['upper', [1, 1]],
  ['trim', [1, 1]],
  ['len', [1, 1]],
  ['contains', [2, 2]],
  ['startsWith', [2, 2]],
  ['endsWith', [2, 2]],
  ['coalesce', [1, 8]],
]);

const CONSTANTS = new Map([
  ['PI', Math.PI],
  ['E', Math.E],
]);

export class ExpressionSyntaxError extends Error {
  constructor(message, position = -1) {
    super(position >= 0 ? `${message} (at position ${position})` : message);
    this.name = 'ExpressionSyntaxError';
    this.position = position;
  }
}

function isDigit(ch) {
  return ch >= '0' && ch <= '9';
}

function isIdentStart(ch) {
  return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z') || ch === '_' || ch === '$';
}

function isIdentPart(ch) {
  return isIdentStart(ch) || isDigit(ch);
}

/**
 * Tokenizes an expression string into a flat token array.
 */
export function tokenizeExpression(source) {
  if (typeof source !== 'string') {
    throw new ExpressionSyntaxError('Expression must be a string', 0);
  }
  const input = source.trim();
  if (!input) {
    throw new ExpressionSyntaxError('Expression cannot be empty', 0);
  }
  if (input.length > MAX_EXPRESSION_LENGTH) {
    throw new ExpressionSyntaxError(
      `Expression exceeds maximum length of ${MAX_EXPRESSION_LENGTH} characters`,
      0
    );
  }

  const tokens = [];
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      i += 1;
      continue;
    }

    // Number literal (integer, float, scientific notation)
    if (isDigit(ch) || (ch === '.' && i + 1 < input.length && isDigit(input[i + 1]))) {
      const start = i;
      while (i < input.length && isDigit(input[i])) i += 1;
      if (i < input.length && input[i] === '.') {
        i += 1;
        while (i < input.length && isDigit(input[i])) i += 1;
      }
      if (i < input.length && (input[i] === 'e' || input[i] === 'E')) {
        i += 1;
        if (i < input.length && (input[i] === '+' || input[i] === '-')) i += 1;
        if (i >= input.length || !isDigit(input[i])) {
          throw new ExpressionSyntaxError('Invalid exponent in numeric literal', start);
        }
        while (i < input.length && isDigit(input[i])) i += 1;
      }
      const raw = input.slice(start, i);
      const value = Number(raw);
      if (!Number.isFinite(value)) {
        throw new ExpressionSyntaxError(`Invalid numeric literal "${raw}"`, start);
      }
      tokens.push({ type: 'number', value, pos: start });
      continue;
    }

    // String literal
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i += 1;
      let str = '';
      let closed = false;
      while (i < input.length) {
        const c = input[i];
        if (c === '\\') {
          i += 1;
          if (i >= input.length) break;
          const esc = input[i];
          if (esc === 'n') str += '\n';
          else if (esc === 'r') str += '\r';
          else if (esc === 't') str += '\t';
          else str += esc;
          i += 1;
          continue;
        }
        if (c === quote) {
          closed = true;
          i += 1;
          break;
        }
        str += c;
        i += 1;
      }
      if (!closed) {
        throw new ExpressionSyntaxError('Unterminated string literal', start);
      }
      tokens.push({ type: 'string', value: str, pos: start });
      continue;
    }

    // Identifiers & keywords
    if (isIdentStart(ch)) {
      const start = i;
      while (i < input.length && isIdentPart(input[i])) i += 1;
      const name = input.slice(start, i);
      if (name === 'true') {
        tokens.push({ type: 'boolean', value: true, pos: start });
      } else if (name === 'false') {
        tokens.push({ type: 'boolean', value: false, pos: start });
      } else if (name === 'null') {
        tokens.push({ type: 'null', value: null, pos: start });
      } else {
        tokens.push({ type: 'ident', value: name, pos: start });
      }
      continue;
    }

    // Multi-char operators
    const three = input.slice(i, i + 3);
    if (three === '===' || three === '!==') {
      tokens.push({ type: 'op', value: three === '===' ? '==' : '!=', pos: i });
      i += 3;
      continue;
    }

    const two = input.slice(i, i + 2);
    if (
      two === '==' ||
      two === '!=' ||
      two === '<=' ||
      two === '>=' ||
      two === '&&' ||
      two === '||' ||
      two === '**'
    ) {
      tokens.push({ type: 'op', value: two, pos: i });
      i += 2;
      continue;
    }

    // Single-char operators & punctuation
    if ('+-*/%<>!?(),.:'.includes(ch)) {
      const type = ch === '(' || ch === ')' || ch === ',' || ch === '.' || ch === '?' || ch === ':'
        ? ch
        : 'op';
      tokens.push({ type, value: ch, pos: i });
      i += 1;
      continue;
    }

    throw new ExpressionSyntaxError(`Unexpected character "${ch}"`, i);
  }

  tokens.push({ type: 'eof', value: null, pos: input.length });
  return tokens;
}

/**
 * Parses an expression string into a validated AST.
 */
export function parseExpression(source) {
  const tokens = tokenizeExpression(source);
  let cursor = 0;
  let nodeCount = 0;

  function peek() {
    return tokens[cursor];
  }

  function advance() {
    const tok = tokens[cursor];
    cursor += 1;
    return tok;
  }

  function expect(type, message) {
    const tok = peek();
    if (tok.type !== type) {
      throw new ExpressionSyntaxError(message || `Expected "${type}"`, tok.pos);
    }
    return advance();
  }

  function track(node, depth) {
    if (depth > MAX_AST_DEPTH) {
      throw new ExpressionSyntaxError(`Expression exceeds max nesting depth of ${MAX_AST_DEPTH}`);
    }
    nodeCount += 1;
    if (nodeCount > MAX_AST_NODES) {
      throw new ExpressionSyntaxError(`Expression exceeds max AST node count of ${MAX_AST_NODES}`);
    }
    return node;
  }

  function parseTernary(depth) {
    const cond = parseOr(depth);
    if (peek().type === '?') {
      advance();
      const consequent = parseTernary(depth + 1);
      expect(':', 'Expected ":" in ternary expression');
      const alternate = parseTernary(depth + 1);
      return track({ type: 'Conditional', test: cond, consequent, alternate }, depth + 1);
    }
    return cond;
  }

  function parseOr(depth) {
    let left = parseAnd(depth);
    while (peek().type === 'op' && peek().value === '||') {
      advance();
      const right = parseAnd(depth);
      left = track({ type: 'Logical', op: '||', left, right }, depth + 1);
    }
    return left;
  }

  function parseAnd(depth) {
    let left = parseEquality(depth);
    while (peek().type === 'op' && peek().value === '&&') {
      advance();
      const right = parseEquality(depth);
      left = track({ type: 'Logical', op: '&&', left, right }, depth + 1);
    }
    return left;
  }

  function parseEquality(depth) {
    let left = parseComparison(depth);
    while (peek().type === 'op' && (peek().value === '==' || peek().value === '!=')) {
      const op = advance().value;
      const right = parseComparison(depth);
      left = track({ type: 'Binary', op, left, right }, depth + 1);
    }
    return left;
  }

  function parseComparison(depth) {
    let left = parseAdditive(depth);
    while (
      peek().type === 'op' &&
      (peek().value === '<' || peek().value === '<=' || peek().value === '>' || peek().value === '>=')
    ) {
      const op = advance().value;
      const right = parseAdditive(depth);
      left = track({ type: 'Binary', op, left, right }, depth + 1);
    }
    return left;
  }

  function parseAdditive(depth) {
    let left = parseMultiplicative(depth);
    while (peek().type === 'op' && (peek().value === '+' || peek().value === '-')) {
      const op = advance().value;
      const right = parseMultiplicative(depth);
      left = track({ type: 'Binary', op, left, right }, depth + 1);
    }
    return left;
  }

  function parseMultiplicative(depth) {
    let left = parsePower(depth);
    while (
      peek().type === 'op' &&
      (peek().value === '*' || peek().value === '/' || peek().value === '%')
    ) {
      const op = advance().value;
      const right = parsePower(depth);
      left = track({ type: 'Binary', op, left, right }, depth + 1);
    }
    return left;
  }

  function parsePower(depth) {
    const base = parseUnary(depth);
    if (peek().type === 'op' && peek().value === '**') {
      advance();
      const exponent = parsePower(depth + 1); // right-associative
      return track({ type: 'Binary', op: '**', left: base, right: exponent }, depth + 1);
    }
    return base;
  }

  function parseUnary(depth) {
    const tok = peek();
    if (tok.type === 'op' && (tok.value === '-' || tok.value === '+' || tok.value === '!')) {
      advance();
      const argument = parseUnary(depth + 1);
      return track({ type: 'Unary', op: tok.value, argument }, depth + 1);
    }
    return parsePrimary(depth);
  }

  function parsePrimary(depth) {
    const tok = peek();

    if (tok.type === 'number') {
      advance();
      return track({ type: 'NumberLiteral', value: tok.value }, depth);
    }
    if (tok.type === 'string') {
      advance();
      return track({ type: 'StringLiteral', value: tok.value }, depth);
    }
    if (tok.type === 'boolean') {
      advance();
      return track({ type: 'BooleanLiteral', value: tok.value }, depth);
    }
    if (tok.type === 'null') {
      advance();
      return track({ type: 'NullLiteral', value: null }, depth);
    }

    if (tok.type === '(') {
      advance();
      const expr = parseTernary(depth + 1);
      expect(')', 'Expected closing ")"');
      return expr;
    }

    if (tok.type === 'ident') {
      advance();
      if (BLOCKED_KEYS.has(tok.value)) {
        throw new ExpressionSyntaxError(`Access to forbidden identifier "${tok.value}"`, tok.pos);
      }

      // Function call: ident(...)
      if (peek().type === '(') {
        advance();
        const args = [];
        if (peek().type !== ')') {
          args.push(parseTernary(depth + 1));
          while (peek().type === ',') {
            advance();
            args.push(parseTernary(depth + 1));
          }
        }
        expect(')', `Expected ")" after arguments to "${tok.value}"`);

        const spec = WASM_MATH_FUNCTIONS.get(tok.value) || GENERAL_FUNCTIONS.get(tok.value);
        if (!spec) {
          throw new ExpressionSyntaxError(`Unknown function "${tok.value}"`, tok.pos);
        }
        const [minArgs, maxArgs] = spec;
        if (args.length < minArgs || args.length > maxArgs) {
          const expected = minArgs === maxArgs ? `${minArgs}` : `${minArgs}-${maxArgs}`;
          throw new ExpressionSyntaxError(
            `Function "${tok.value}" expects ${expected} argument(s), got ${args.length}`,
            tok.pos
          );
        }
        return track({ type: 'Call', name: tok.value, args }, depth);
      }

      // Built-in numeric constant (only when not followed by member access)
      if (CONSTANTS.has(tok.value) && peek().type !== '.') {
        return track({ type: 'NumberLiteral', value: CONSTANTS.get(tok.value) }, depth);
      }

      // Identifier or dot-separated member path (e.g., meta.movingAverage.avg)
      const parts = [tok.value];
      while (peek().type === '.') {
        advance();
        const prop = expect('ident', 'Expected property name after "."');
        if (BLOCKED_KEYS.has(prop.value)) {
          throw new ExpressionSyntaxError(`Access to forbidden property "${prop.value}"`, prop.pos);
        }
        parts.push(prop.value);
      }

      return track({ type: 'Member', path: parts, name: parts.join('.') }, depth);
    }

    throw new ExpressionSyntaxError(
      tok.type === 'eof' ? 'Unexpected end of expression' : `Unexpected token "${tok.value}"`,
      tok.pos
    );
  }

  const ast = parseTernary(0);
  if (peek().type !== 'eof') {
    throw new ExpressionSyntaxError(`Unexpected trailing token "${peek().value}"`, peek().pos);
  }

  return ast;
}

/**
 * Statically analyzes a parsed AST: extracts referenced variable paths and
 * checks whether the expression can be compiled to the zero-allocation WASM f64 path.
 */
export function analyzeExpression(ast) {
  const paramsSet = new Set();
  const callsSet = new Set();
  let wasmCompatible = true;
  let wasmIncompatibilityReason = null;
  let nodeCount = 0;

  function disallowWasm(reason) {
    if (wasmCompatible) {
      wasmCompatible = false;
      wasmIncompatibilityReason = reason;
    }
  }

  function visit(node) {
    if (!node) return;
    nodeCount += 1;

    switch (node.type) {
      case 'NumberLiteral':
      case 'BooleanLiteral':
        return;
      case 'StringLiteral':
        disallowWasm('Uses string literal');
        return;
      case 'NullLiteral':
        disallowWasm('Uses null literal');
        return;
      case 'Member':
        paramsSet.add(node.name);
        return;
      case 'Unary':
        visit(node.argument);
        return;
      case 'Binary':
        visit(node.left);
        visit(node.right);
        return;
      case 'Logical':
        visit(node.left);
        visit(node.right);
        return;
      case 'Conditional':
        visit(node.test);
        visit(node.consequent);
        visit(node.alternate);
        return;
      case 'Call':
        callsSet.add(node.name);
        if (!WASM_MATH_FUNCTIONS.has(node.name)) {
          disallowWasm(`Calls non-WASM function "${node.name}"`);
        }
        for (const arg of node.args) visit(arg);
        return;
      default:
        disallowWasm(`Unsupported AST node "${node.type}"`);
    }
  }

  visit(ast);

  const params = [...paramsSet];
  // Cap WASM scalar function signature params to keep trampolines lean
  if (params.length > 32) {
    disallowWasm(`Too many input variables (${params.length} > 32) for WASM path`);
  }

  return {
    params,
    calls: [...callsSet],
    nodeCount,
    wasmCompatible,
    wasmIncompatibilityReason,
  };
}

/**
 * Safely reads a dot-separated path from an event context object.
 * Strictly blocks prototype-pollution keys and only reads own properties.
 */
export function resolvePath(context, parts) {
  if (!context || typeof context !== 'object') return undefined;
  let current = context;
  for (let i = 0; i < parts.length; i += 1) {
    const key = parts[i];
    if (BLOCKED_KEYS.has(key)) return undefined;
    if (current === null || typeof current !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, key)) return undefined;
    current = current[key];
  }
  return current;
}

function callBuiltin(name, args) {
  switch (name) {
    case 'abs': return Math.abs(Number(args[0]));
    case 'sqrt': return Math.sqrt(Number(args[0]));
    case 'floor': return Math.floor(Number(args[0]));
    case 'ceil': return Math.ceil(Number(args[0]));
    case 'round': return Math.floor(Number(args[0]) + 0.5);
    case 'trunc': return Math.trunc(Number(args[0]));
    case 'isnan': return Number.isNaN(Number(args[0])) ? 1 : 0;
    case 'isfinite': return Number.isFinite(Number(args[0])) ? 1 : 0;
    case 'sign': {
      const v = Number(args[0]);
      return Number.isNaN(v) ? Number.NaN : v > 0 ? 1 : v < 0 ? -1 : 0;
    }
    case 'exp': return Math.exp(Number(args[0]));
    case 'log': return Math.log(Number(args[0]));
    case 'sin': return Math.sin(Number(args[0]));
    case 'cos': return Math.cos(Number(args[0]));
    case 'tan': return Math.tan(Number(args[0]));
    case 'min': return Math.min(...args.map(Number));
    case 'max': return Math.max(...args.map(Number));
    case 'pow': return Math.pow(Number(args[0]), Number(args[1]));
    case 'clamp': {
      const x = Number(args[0]);
      const lo = Number(args[1]);
      const hi = Number(args[2]);
      return Math.min(Math.max(x, lo), hi);
    }
    case 'lerp': {
      const a = Number(args[0]);
      const b = Number(args[1]);
      const t = Number(args[2]);
      return a + (b - a) * t;
    }
    case 'lower': return args[0] == null ? '' : String(args[0]).toLowerCase();
    case 'upper': return args[0] == null ? '' : String(args[0]).toUpperCase();
    case 'trim': return args[0] == null ? '' : String(args[0]).trim();
    case 'len': {
      const v = args[0];
      if (v == null) return 0;
      if (typeof v === 'string' || Array.isArray(v)) return v.length;
      return String(v).length;
    }
    case 'contains':
      return args[0] != null && args[1] != null
        ? String(args[0]).includes(String(args[1]))
        : false;
    case 'startsWith':
      return args[0] != null && args[1] != null
        ? String(args[0]).startsWith(String(args[1]))
        : false;
    case 'endsWith':
      return args[0] != null && args[1] != null
        ? String(args[0]).endsWith(String(args[1]))
        : false;
    case 'coalesce': {
      for (const a of args) {
        if (a !== null && a !== undefined && !(typeof a === 'number' && Number.isNaN(a))) {
          return a;
        }
      }
      return null;
    }
    default:
      throw new Error(`Unsupported function "${name}"`);
  }
}

/**
 * Evaluates a parsed AST against a context object using zero-eval interpretation.
 */
export function evaluateAst(ast, context = {}) {
  switch (ast.type) {
    case 'NumberLiteral':
    case 'StringLiteral':
    case 'BooleanLiteral':
    case 'NullLiteral':
      return ast.value;

    case 'Member': {
      const val = resolvePath(context, ast.path);
      return val === undefined ? 0 : val;
    }

    case 'Unary': {
      const v = evaluateAst(ast.argument, context);
      if (ast.op === '-') return -Number(v);
      if (ast.op === '+') return +Number(v);
      if (ast.op === '!') return !v;
      throw new Error(`Unsupported unary op "${ast.op}"`);
    }

    case 'Binary': {
      const left = evaluateAst(ast.left, context);
      const right = evaluateAst(ast.right, context);
      switch (ast.op) {
        case '+':
          if (typeof left === 'string' || typeof right === 'string') {
            return String(left ?? '') + String(right ?? '');
          }
          return Number(left) + Number(right);
        case '-': return Number(left) - Number(right);
        case '*': return Number(left) * Number(right);
        case '/': return Number(left) / Number(right);
        case '%': return Number(left) % Number(right);
        case '**': return Math.pow(Number(left), Number(right));
        case '==': return left === right || (Number.isNaN(left) ? false : left == right); // eslint-disable-line eqeqeq
        case '!=': return !(left === right || (Number.isNaN(left) ? false : left == right)); // eslint-disable-line eqeqeq
        case '<': return left < right;
        case '<=': return left <= right;
        case '>': return left > right;
        case '>=': return left >= right;
        default:
          throw new Error(`Unsupported binary op "${ast.op}"`);
      }
    }

    case 'Logical': {
      const left = evaluateAst(ast.left, context);
      if (ast.op === '&&') return left ? evaluateAst(ast.right, context) : left;
      if (ast.op === '||') return left ? left : evaluateAst(ast.right, context);
      throw new Error(`Unsupported logical op "${ast.op}"`);
    }

    case 'Conditional':
      return evaluateAst(ast.test, context)
        ? evaluateAst(ast.consequent, context)
        : evaluateAst(ast.alternate, context);

    case 'Call': {
      const args = ast.args.map((arg) => evaluateAst(arg, context));
      return callBuiltin(ast.name, args);
    }

    default:
      throw new Error(`Unsupported AST node "${ast.type}"`);
  }
}

/**
 * Validates an expression string without throwing.
 */
export function validateExpression(source) {
  try {
    const ast = parseExpression(source);
    const analysis = analyzeExpression(ast);
    return { ok: true, errors: [], ast, analysis };
  } catch (err) {
    return {
      ok: false,
      errors: [err.message],
      ast: null,
      analysis: null,
    };
  }
}
