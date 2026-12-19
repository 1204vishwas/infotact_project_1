/**
 * Zero-dependency WebAssembly v1 binary compiler for NexusFlow expressions.
 *
 * Compiles pure numeric/boolean expression ASTs directly into real WASM machine
 * bytecode (`Uint8Array`) with:
 *   - `eval(...f64) -> f64`        Zero-allocation scalar entry point
 *   - `evalBatch(inPtr, outPtr, n)` Tight linear-memory loop over Float64Array buffers
 *   - Minimal `env` math imports (only emitted when pow/exp/log/sin/cos/tan are used)
 *   - Automatic transparent fallback to the safe AST evaluator for string/object rules
 *   - Compiled module cache for instant rule re-activation
 */

import {
  analyzeExpression,
  evaluateAst,
  parseExpression,
  resolvePath,
} from './expressionEngine.js';

// WASM Binary Format Constants
const WASM_MAGIC = [0x00, 0x61, 0x73, 0x6d];
const WASM_VERSION = [0x01, 0x00, 0x00, 0x00];

const SEC_TYPE = 1;
const SEC_IMPORT = 2;
const SEC_FUNCTION = 3;
const SEC_MEMORY = 5;
const SEC_EXPORT = 7;
const SEC_CODE = 10;

const TYPE_I32 = 0x7f;
const TYPE_F64 = 0x7c;
const TYPE_FUNC = 0x60;
const BLOCK_EMPTY = 0x40;

const OP_BLOCK = 0x02;
const OP_LOOP = 0x03;
const OP_IF = 0x04;
const OP_ELSE = 0x05;
const OP_END = 0x0b;
const OP_BR = 0x0c;
const OP_BR_IF = 0x0d;
const OP_CALL = 0x10;

const OP_LOCAL_GET = 0x20;
const OP_LOCAL_SET = 0x21;
const OP_LOCAL_TEE = 0x22;

const OP_F64_LOAD = 0x2b;
const OP_F64_STORE = 0x39;

const OP_I32_CONST = 0x41;
const OP_F64_CONST = 0x44;

const OP_I32_LT_U = 0x49;
const OP_I32_GE_U = 0x4f;
const OP_I32_ADD = 0x6a;
const OP_I32_MUL = 0x6c;
const OP_I32_AND = 0x71;

const OP_F64_EQ = 0x61;
const OP_F64_NE = 0x62;
const OP_F64_LT = 0x63;
const OP_F64_GT = 0x64;
const OP_F64_LE = 0x65;
const OP_F64_GE = 0x66;

const OP_F64_ABS = 0x99;
const OP_F64_NEG = 0x9a;
const OP_F64_CEIL = 0x9b;
const OP_F64_FLOOR = 0x9c;
const OP_F64_TRUNC = 0x9d;
const OP_F64_SQRT = 0x9f;
const OP_F64_ADD = 0xa0;
const OP_F64_SUB = 0xa1;
const OP_F64_MUL = 0xa2;
const OP_F64_DIV = 0xa3;
const OP_F64_MIN = 0xa4;
const OP_F64_MAX = 0xa5;

const OP_F64_CONVERT_I32_U = 0xb8;

const IMPORTED_MATH = new Map([
  ['exp', { arity: 1, fn: Math.exp }],
  ['log', { arity: 1, fn: Math.log }],
  ['sin', { arity: 1, fn: Math.sin }],
  ['cos', { arity: 1, fn: Math.cos }],
  ['tan', { arity: 1, fn: Math.tan }],
  ['pow', { arity: 2, fn: Math.pow }],
]);

// Cache compiled WASM modules keyed by normalized expression source
const MODULE_CACHE = new Map();
const MAX_CACHE_ENTRIES = 256;

const DEFAULT_MEMORY_PAGES = 16; // 1 MB initial linear memory
const MAX_MEMORY_PAGES = 256;    // 16 MB ceiling

const textEncoder = new TextEncoder();

function encodeU32(value) {
  let v = value >>> 0;
  const out = [];
  do {
    let byte = v & 0x7f;
    v >>>= 7;
    if (v !== 0) byte |= 0x80;
    out.push(byte);
  } while (v !== 0);
  return out;
}

function encodeS32(value) {
  let v = value | 0;
  const out = [];
  while (true) {
    const byte = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (byte & 0x40) === 0) || (v === -1 && (byte & 0x40) !== 0)) {
      out.push(byte);
      break;
    }
    out.push(byte | 0x80);
  }
  return out;
}

const f64Scratch = new ArrayBuffer(8);
const f64View = new DataView(f64Scratch);
const f64Bytes = new Uint8Array(f64Scratch);

function encodeF64(value) {
  f64View.setFloat64(0, value, true); // little-endian
  return [
    f64Bytes[0], f64Bytes[1], f64Bytes[2], f64Bytes[3],
    f64Bytes[4], f64Bytes[5], f64Bytes[6], f64Bytes[7],
  ];
}

function encodeString(str) {
  const bytes = textEncoder.encode(str);
  return [...encodeU32(bytes.length), ...bytes];
}

function encodeVec(items) {
  const flat = [...encodeU32(items.length)];
  for (const item of items) {
    for (let i = 0; i < item.length; i += 1) {
      flat.push(item[i]);
    }
  }
  return flat;
}

function encodeSection(id, payload) {
  return [id, ...encodeU32(payload.length), ...payload];
}

/**
 * Emits a valid WebAssembly v1 binary module for the given numeric/boolean AST.
 *
 * @param {object} ast
 * @param {string[]} params - Ordered variable paths bound to scalar parameters.
 * @returns {{ bytes: Uint8Array, imports: string[], paramCount: number }}
 */
export function emitWasmModule(ast, params = []) {
  const paramIndex = new Map();
  params.forEach((p, idx) => paramIndex.set(p, idx));
  const paramCount = params.length;

  // Collect only the env math functions actually called by this AST
  const neededImports = [];
  const importIndex = new Map();
  function scanImports(node) {
    if (!node) return;
    if (node.type === 'Call') {
      if (IMPORTED_MATH.has(node.name) && !importIndex.has(node.name)) {
        importIndex.set(node.name, neededImports.length);
        neededImports.push(node.name);
      }
      for (const a of node.args) scanImports(a);
    } else if (node.type === 'Unary') {
      scanImports(node.argument);
    } else if (node.type === 'Binary' || node.type === 'Logical') {
      if (node.type === 'Binary' && node.op === '**' && !importIndex.has('pow')) {
        importIndex.set('pow', neededImports.length);
        neededImports.push('pow');
      }
      scanImports(node.left);
      scanImports(node.right);
    } else if (node.type === 'Conditional') {
      scanImports(node.test);
      scanImports(node.consequent);
      scanImports(node.alternate);
    }
  }
  scanImports(ast);

  // Build type table
  const types = [];
  const evalTypeIdx = types.length;
  types.push([
    TYPE_FUNC,
    ...encodeVec(Array.from({ length: paramCount }, () => [TYPE_F64])),
    ...encodeVec([[TYPE_F64]]),
  ]);

  const batchTypeIdx = types.length;
  types.push([
    TYPE_FUNC,
    ...encodeVec([[TYPE_I32], [TYPE_I32], [TYPE_I32]]),
    ...encodeVec([]),
  ]);

  let unaryImportTypeIdx = -1;
  let binaryImportTypeIdx = -1;
  const importEntries = [];

  for (const fnName of neededImports) {
    const { arity } = IMPORTED_MATH.get(fnName);
    let typeIdx;
    if (arity === 1) {
      if (unaryImportTypeIdx === -1) {
        unaryImportTypeIdx = types.length;
        types.push([TYPE_FUNC, ...encodeVec([[TYPE_F64]]), ...encodeVec([[TYPE_F64]])]);
      }
      typeIdx = unaryImportTypeIdx;
    } else {
      if (binaryImportTypeIdx === -1) {
        binaryImportTypeIdx = types.length;
        types.push([TYPE_FUNC, ...encodeVec([[TYPE_F64], [TYPE_F64]]), ...encodeVec([[TYPE_F64]])]);
      }
      typeIdx = binaryImportTypeIdx;
    }
    importEntries.push([
      ...encodeString('env'),
      ...encodeString(fnName),
      0x00, // import kind: func
      ...encodeU32(typeIdx),
    ]);
  }

  // Function indices: imported funcs come first
  const evalFuncIdx = neededImports.length;
  const batchFuncIdx = neededImports.length + 1;

  // Dynamic scratch f64 local allocator for eval()
  const freeLocals = [];
  let totalScratchLocals = 0;

  function acquireLocal() {
    if (freeLocals.length > 0) return freeLocals.pop();
    const idx = paramCount + totalScratchLocals;
    totalScratchLocals += 1;
    return idx;
  }

  function releaseLocal(idx) {
    freeLocals.push(idx);
  }

  const body = [];
  const push = (...bytes) => {
    for (let i = 0; i < bytes.length; i += 1) body.push(bytes[i]);
  };

  function emitF64Const(val) {
    push(OP_F64_CONST, ...encodeF64(val));
  }

  function emitI32Const(val) {
    push(OP_I32_CONST, ...encodeS32(val));
  }

  /**
   * Assumes an f64 value is on top of stack; replaces it with i32 (0 or 1):
   * true iff value != 0.0 && !isNaN(value).
   */
  function emitF64ToTruthyI32() {
    const tmp = acquireLocal();
    push(OP_LOCAL_TEE, ...encodeU32(tmp));
    emitF64Const(0);
    push(OP_F64_NE);
    push(OP_LOCAL_GET, ...encodeU32(tmp));
    push(OP_LOCAL_GET, ...encodeU32(tmp));
    push(OP_F64_EQ);
    push(OP_I32_AND);
    releaseLocal(tmp);
  }

  function emitNode(node) {
    switch (node.type) {
      case 'NumberLiteral':
        emitF64Const(node.value);
        return;

      case 'BooleanLiteral':
        emitF64Const(node.value ? 1 : 0);
        return;

      case 'Member': {
        const idx = paramIndex.get(node.name);
        if (idx === undefined) {
          emitF64Const(0);
        } else {
          push(OP_LOCAL_GET, ...encodeU32(idx));
        }
        return;
      }

      case 'Unary': {
        if (node.op === '-') {
          emitNode(node.argument);
          push(OP_F64_NEG);
          return;
        }
        if (node.op === '+') {
          emitNode(node.argument);
          return;
        }
        if (node.op === '!') {
          emitNode(node.argument);
          emitF64ToTruthyI32();
          push(OP_IF, TYPE_F64);
          emitF64Const(0);
          push(OP_ELSE);
          emitF64Const(1);
          push(OP_END);
          return;
        }
        throw new Error(`Unsupported WASM unary operator "${node.op}"`);
      }

      case 'Binary': {
        if (node.op === '**') {
          emitNode(node.left);
          emitNode(node.right);
          push(OP_CALL, ...encodeU32(importIndex.get('pow')));
          return;
        }
        if (node.op === '%') {
          // x - trunc(x / y) * y
          const lx = acquireLocal();
          const ly = acquireLocal();
          emitNode(node.left);
          push(OP_LOCAL_SET, ...encodeU32(lx));
          emitNode(node.right);
          push(OP_LOCAL_SET, ...encodeU32(ly));
          push(OP_LOCAL_GET, ...encodeU32(lx));
          push(OP_LOCAL_GET, ...encodeU32(lx));
          push(OP_LOCAL_GET, ...encodeU32(ly));
          push(OP_F64_DIV, OP_F64_TRUNC);
          push(OP_LOCAL_GET, ...encodeU32(ly));
          push(OP_F64_MUL, OP_F64_SUB);
          releaseLocal(ly);
          releaseLocal(lx);
          return;
        }

        emitNode(node.left);
        emitNode(node.right);

        switch (node.op) {
          case '+': push(OP_F64_ADD); return;
          case '-': push(OP_F64_SUB); return;
          case '*': push(OP_F64_MUL); return;
          case '/': push(OP_F64_DIV); return;
          case '==': push(OP_F64_EQ, OP_F64_CONVERT_I32_U); return;
          case '!=': push(OP_F64_NE, OP_F64_CONVERT_I32_U); return;
          case '<': push(OP_F64_LT, OP_F64_CONVERT_I32_U); return;
          case '<=': push(OP_F64_LE, OP_F64_CONVERT_I32_U); return;
          case '>': push(OP_F64_GT, OP_F64_CONVERT_I32_U); return;
          case '>=': push(OP_F64_GE, OP_F64_CONVERT_I32_U); return;
          default:
            throw new Error(`Unsupported WASM binary operator "${node.op}"`);
        }
      }

      case 'Logical': {
        // Short-circuit JS semantics for numeric values:
        //   a && b  ==>  truthy(a) ? b : a
        //   a || b  ==>  truthy(a) ? a : b
        const tmp = acquireLocal();
        emitNode(node.left);
        push(OP_LOCAL_TEE, ...encodeU32(tmp));
        emitF64ToTruthyI32();
        push(OP_IF, TYPE_F64);
        if (node.op === '&&') {
          emitNode(node.right);
        } else {
          push(OP_LOCAL_GET, ...encodeU32(tmp));
        }
        push(OP_ELSE);
        if (node.op === '&&') {
          push(OP_LOCAL_GET, ...encodeU32(tmp));
        } else {
          emitNode(node.right);
        }
        push(OP_END);
        releaseLocal(tmp);
        return;
      }

      case 'Conditional': {
        emitNode(node.test);
        emitF64ToTruthyI32();
        push(OP_IF, TYPE_F64);
        emitNode(node.consequent);
        push(OP_ELSE);
        emitNode(node.alternate);
        push(OP_END);
        return;
      }

      case 'Call': {
        const name = node.name;
        if (IMPORTED_MATH.has(name)) {
          for (const a of node.args) emitNode(a);
          push(OP_CALL, ...encodeU32(importIndex.get(name)));
          return;
        }
        switch (name) {
          case 'abs':
            emitNode(node.args[0]);
            push(OP_F64_ABS);
            return;
          case 'sqrt':
            emitNode(node.args[0]);
            push(OP_F64_SQRT);
            return;
          case 'floor':
            emitNode(node.args[0]);
            push(OP_F64_FLOOR);
            return;
          case 'ceil':
            emitNode(node.args[0]);
            push(OP_F64_CEIL);
            return;
          case 'trunc':
            emitNode(node.args[0]);
            push(OP_F64_TRUNC);
            return;
          case 'round':
            // Match JS Math.round(x) semantics via floor(x + 0.5)
            emitNode(node.args[0]);
            emitF64Const(0.5);
            push(OP_F64_ADD, OP_F64_FLOOR);
            return;
          case 'min':
            emitNode(node.args[0]);
            for (let i = 1; i < node.args.length; i += 1) {
              emitNode(node.args[i]);
              push(OP_F64_MIN);
            }
            return;
          case 'max':
            emitNode(node.args[0]);
            for (let i = 1; i < node.args.length; i += 1) {
              emitNode(node.args[i]);
              push(OP_F64_MAX);
            }
            return;
          case 'clamp':
            emitNode(node.args[0]);
            emitNode(node.args[1]);
            push(OP_F64_MAX);
            emitNode(node.args[2]);
            push(OP_F64_MIN);
            return;
          case 'lerp': {
            // a + (b - a) * t
            const la = acquireLocal();
            emitNode(node.args[0]);
            push(OP_LOCAL_TEE, ...encodeU32(la));
            emitNode(node.args[1]);
            push(OP_LOCAL_GET, ...encodeU32(la));
            push(OP_F64_SUB);
            emitNode(node.args[2]);
            push(OP_F64_MUL, OP_F64_ADD);
            releaseLocal(la);
            return;
          }
          case 'isnan': {
            const tmp = acquireLocal();
            emitNode(node.args[0]);
            push(OP_LOCAL_TEE, ...encodeU32(tmp));
            push(OP_LOCAL_GET, ...encodeU32(tmp));
            push(OP_F64_NE, OP_F64_CONVERT_I32_U);
            releaseLocal(tmp);
            return;
          }
          case 'isfinite': {
            const tmp = acquireLocal();
            emitNode(node.args[0]);
            push(OP_LOCAL_TEE, ...encodeU32(tmp));
            push(OP_LOCAL_GET, ...encodeU32(tmp));
            push(OP_F64_SUB);
            emitF64Const(0);
            push(OP_F64_EQ, OP_F64_CONVERT_I32_U);
            releaseLocal(tmp);
            return;
          }
          case 'sign': {
            const tmp = acquireLocal();
            emitNode(node.args[0]);
            push(OP_LOCAL_TEE, ...encodeU32(tmp));
            push(OP_LOCAL_GET, ...encodeU32(tmp));
            push(OP_F64_NE); // isNaN
            push(OP_IF, TYPE_F64);
            emitF64Const(Number.NaN);
            push(OP_ELSE);
            push(OP_LOCAL_GET, ...encodeU32(tmp));
            emitF64Const(0);
            push(OP_F64_GT);
            push(OP_IF, TYPE_F64);
            emitF64Const(1);
            push(OP_ELSE);
            push(OP_LOCAL_GET, ...encodeU32(tmp));
            emitF64Const(0);
            push(OP_F64_LT);
            push(OP_IF, TYPE_F64);
            emitF64Const(-1);
            push(OP_ELSE);
            emitF64Const(0);
            push(OP_END, OP_END, OP_END);
            releaseLocal(tmp);
            return;
          }
          default:
            throw new Error(`Unsupported WASM function "${name}"`);
        }
      }

      default:
        throw new Error(`Unsupported WASM AST node "${node.type}"`);
    }
  }

  emitNode(ast);
  push(OP_END);

  const evalLocalDecls = totalScratchLocals > 0
    ? encodeVec([[...encodeU32(totalScratchLocals), TYPE_F64]])
    : encodeVec([]);
  const evalCode = [...evalLocalDecls, ...body];

  // Build evalBatch(inPtr: i32 [0], outPtr: i32 [1], count: i32 [2])
  // Local [3]: i (i32 loop counter)
  // Local [4]: rowOffset (i32 byte offset into inPtr)
  const batchBody = [];
  const bpush = (...bytes) => {
    for (let i = 0; i < bytes.length; i += 1) batchBody.push(bytes[i]);
  };
  const rowStrideBytes = paramCount * 8;

  // i = 0
  bpush(OP_I32_CONST, ...encodeS32(0));
  bpush(OP_LOCAL_SET, ...encodeU32(3));
  // rowOffset = inPtr
  bpush(OP_LOCAL_GET, ...encodeU32(0));
  bpush(OP_LOCAL_SET, ...encodeU32(4));

  bpush(OP_BLOCK, BLOCK_EMPTY);
  bpush(OP_LOOP, BLOCK_EMPTY);
  // if (i >= count) break;
  bpush(OP_LOCAL_GET, ...encodeU32(3));
  bpush(OP_LOCAL_GET, ...encodeU32(2));
  bpush(OP_I32_GE_U);
  bpush(OP_BR_IF, ...encodeU32(1));

  // Push destination address: outPtr + i * 8
  bpush(OP_LOCAL_GET, ...encodeU32(1));
  bpush(OP_LOCAL_GET, ...encodeU32(3));
  bpush(OP_I32_CONST, ...encodeS32(8));
  bpush(OP_I32_MUL, OP_I32_ADD);

  // Load each f64 param from rowOffset + p * 8
  for (let p = 0; p < paramCount; p += 1) {
    bpush(OP_LOCAL_GET, ...encodeU32(4));
    bpush(OP_F64_LOAD, 0x03, ...encodeU32(p * 8));
  }
  bpush(OP_CALL, ...encodeU32(evalFuncIdx));
  bpush(OP_F64_STORE, 0x03, ...encodeU32(0));

  // rowOffset += rowStrideBytes
  if (rowStrideBytes > 0) {
    bpush(OP_LOCAL_GET, ...encodeU32(4));
    bpush(OP_I32_CONST, ...encodeS32(rowStrideBytes));
    bpush(OP_I32_ADD);
    bpush(OP_LOCAL_SET, ...encodeU32(4));
  }

  // i += 1
  bpush(OP_LOCAL_GET, ...encodeU32(3));
  bpush(OP_I32_CONST, ...encodeS32(1));
  bpush(OP_I32_ADD);
  bpush(OP_LOCAL_SET, ...encodeU32(3));

  // if (i < count) continue;
  bpush(OP_LOCAL_GET, ...encodeU32(3));
  bpush(OP_LOCAL_GET, ...encodeU32(2));
  bpush(OP_I32_LT_U);
  bpush(OP_BR_IF, ...encodeU32(0));

  bpush(OP_END, OP_END, OP_END);

  const batchLocalDecls = encodeVec([[...encodeU32(2), TYPE_I32]]);
  const batchCode = [...batchLocalDecls, ...batchBody];

  // Assemble sections
  const sections = [
    ...WASM_MAGIC,
    ...WASM_VERSION,
    ...encodeSection(SEC_TYPE, encodeVec(types)),
  ];

  if (importEntries.length > 0) {
    sections.push(...encodeSection(SEC_IMPORT, encodeVec(importEntries)));
  }

  sections.push(
    ...encodeSection(SEC_FUNCTION, encodeVec([encodeU32(evalTypeIdx), encodeU32(batchTypeIdx)])),
    ...encodeSection(
      SEC_MEMORY,
      encodeVec([[0x01, ...encodeU32(DEFAULT_MEMORY_PAGES), ...encodeU32(MAX_MEMORY_PAGES)]])
    ),
    ...encodeSection(
      SEC_EXPORT,
      encodeVec([
        [...encodeString('memory'), 0x02, ...encodeU32(0)],
        [...encodeString('eval'), 0x00, ...encodeU32(evalFuncIdx)],
        [...encodeString('evalBatch'), 0x00, ...encodeU32(batchFuncIdx)],
      ])
    ),
    ...encodeSection(
      SEC_CODE,
      encodeVec([
        [...encodeU32(evalCode.length), ...evalCode],
        [...encodeU32(batchCode.length), ...batchCode],
      ])
    )
  );

  return {
    bytes: new Uint8Array(sections),
    imports: neededImports,
    paramCount,
  };
}

function buildImportObject(imports) {
  if (!imports.length) return {};
  const env = {};
  for (const name of imports) {
    env[name] = IMPORTED_MATH.get(name).fn;
  }
  return { env };
}

function cacheModule(key, entry) {
  if (MODULE_CACHE.size >= MAX_CACHE_ENTRIES) {
    const firstKey = MODULE_CACHE.keys().next().value;
    MODULE_CACHE.delete(firstKey);
  }
  MODULE_CACHE.set(key, entry);
}

/**
 * Compiles a user-defined expression string into a high-velocity evaluator.
 * Automatically compiles numeric/boolean expressions to WebAssembly bytecode,
 * falling back transparently to the safe AST interpreter for strings/objects.
 *
 * @param {string} source - Expression string (e.g., "value > 80 && delta > 5")
 * @param {object} [options]
 * @param {boolean} [options.forceAst=false] - Force AST interpreter instead of WASM
 * @param {string[]} [options.paramOrder] - Explicit parameter ordering for batch buffers
 */
export function compileExpression(source, options = {}) {
  const normalized = String(source ?? '').trim();
  const ast = parseExpression(normalized);
  const analysis = analyzeExpression(ast);
  const params = Array.isArray(options.paramOrder) && options.paramOrder.length > 0
    ? [...options.paramOrder]
    : analysis.params;
  const paramPaths = params.map((p) => p.split('.'));
  const useWasm = !options.forceAst && analysis.wasmCompatible && typeof WebAssembly !== 'undefined';

  if (useWasm) {
    const cacheKey = `${normalized}|${params.join(',')}`;
    let cached = MODULE_CACHE.get(cacheKey);
    let bytes;
    let imports;
    let module;

    try {
      if (cached) {
        ({ bytes, imports, module } = cached);
      } else {
        const emitted = emitWasmModule(ast, params);
        bytes = emitted.bytes;
        imports = emitted.imports;
        module = new WebAssembly.Module(bytes);
        cacheModule(cacheKey, { bytes, imports, module });
      }

      const instance = new WebAssembly.Instance(module, buildImportObject(imports));
      const wasmEval = instance.exports.eval;
      const wasmEvalBatch = instance.exports.evalBatch;
      const memory = instance.exports.memory;
      const paramCount = params.length;
      const argsScratch = new Array(paramCount);

      const evaluate = (event = {}) => {
        for (let i = 0; i < paramCount; i += 1) {
          const val = resolvePath(event, paramPaths[i]);
          const num = Number(val);
          argsScratch[i] = val === undefined ? 0 : (Number.isNaN(num) ? Number.NaN : num);
        }
        return wasmEval.apply(null, argsScratch);
      };

      const evaluateScalar = (...nums) => wasmEval.apply(null, nums);

      const evaluateBatch = (inputs, count = null, outBuffer = null) => {
        const isTyped = inputs instanceof Float64Array;
        const n = count != null
          ? count
          : isTyped
            ? (paramCount > 0 ? Math.floor(inputs.length / paramCount) : 0)
            : inputs.length;

        const out = outBuffer instanceof Float64Array && outBuffer.length >= n
          ? outBuffer
          : new Float64Array(n);

        if (n === 0) return out;

        const inputElements = n * paramCount;
        const totalBytesNeeded = (inputElements + n) * 8;
        const currentBytes = memory.buffer.byteLength;

        if (totalBytesNeeded > currentBytes) {
          const pagesNeeded = Math.ceil((totalBytesNeeded - currentBytes) / 65536);
          if (currentBytes / 65536 + pagesNeeded <= MAX_MEMORY_PAGES) {
            memory.grow(pagesNeeded);
          } else {
            // Chunk automatically if buffer exceeds MAX_MEMORY_PAGES
            const maxRowsPerChunk = Math.max(
              1,
              Math.floor((currentBytes - 1024) / (8 * (paramCount + 1)))
            );
            const inOffset = 0;
            const outOffset = maxRowsPerChunk * paramCount * 8;
            for (let start = 0; start < n; start += maxRowsPerChunk) {
              const chunk = Math.min(maxRowsPerChunk, n - start);
              const inView = new Float64Array(memory.buffer, inOffset, chunk * paramCount);
              if (isTyped) {
                inView.set(inputs.subarray(start * paramCount, (start + chunk) * paramCount));
              } else {
                for (let r = 0; r < chunk; r += 1) {
                  const evt = inputs[start + r];
                  const base = r * paramCount;
                  for (let p = 0; p < paramCount; p += 1) {
                    const v = resolvePath(evt, paramPaths[p]);
                    inView[base + p] = v === undefined ? 0 : Number(v);
                  }
                }
              }
              wasmEvalBatch(inOffset, outOffset, chunk);
              const outView = new Float64Array(memory.buffer, outOffset, chunk);
              out.set(outView, start);
            }
            return out;
          }
        }

        const inOffset = 0;
        const outOffset = inputElements * 8;
        const inView = new Float64Array(memory.buffer, inOffset, inputElements);

        if (isTyped) {
          inView.set(inputs.subarray(0, inputElements));
        } else {
          for (let r = 0; r < n; r += 1) {
            const evt = inputs[r];
            const base = r * paramCount;
            for (let p = 0; p < paramCount; p += 1) {
              const v = resolvePath(evt, paramPaths[p]);
              inView[base + p] = v === undefined ? 0 : Number(v);
            }
          }
        }

        wasmEvalBatch(inOffset, outOffset, n);
        const outView = new Float64Array(memory.buffer, outOffset, n);
        out.set(outView);
        return out;
      };

      return {
        ok: true,
        source: normalized,
        engine: 'wasm',
        wasmBytes: bytes.byteLength,
        imports,
        params,
        analysis,
        ast,
        evaluate,
        evaluateScalar,
        evaluateBatch,
      };
    } catch (wasmErr) {
      // Fall back gracefully to AST interpreter if WASM compilation unexpectedly fails
      const evaluate = (event = {}) => evaluateAst(ast, event);
      return {
        ok: true,
        source: normalized,
        engine: 'ast',
        wasmBytes: 0,
        imports: [],
        params,
        analysis: { ...analysis, wasmCompatible: false, wasmIncompatibilityReason: wasmErr.message },
        ast,
        evaluate,
        evaluateScalar: (...nums) => {
          const ctx = {};
          for (let i = 0; i < params.length; i += 1) ctx[params[i]] = nums[i];
          return evaluateAst(ast, ctx);
        },
        evaluateBatch: (inputs, count = null, outBuffer = null) => {
          const n = count != null ? count : inputs.length;
          const out = outBuffer instanceof Float64Array && outBuffer.length >= n
            ? outBuffer
            : new Float64Array(n);
          for (let i = 0; i < n; i += 1) {
            out[i] = Number(evaluate(inputs[i]));
          }
          return out;
        },
      };
    }
  }

  // Safe AST interpreter path (strings, null checks, general functions, or forceAst)
  const evaluate = (event = {}) => evaluateAst(ast, event);
  return {
    ok: true,
    source: normalized,
    engine: 'ast',
    wasmBytes: 0,
    imports: [],
    params,
    analysis,
    ast,
    evaluate,
    evaluateScalar: (...nums) => {
      const ctx = {};
      for (let i = 0; i < params.length; i += 1) ctx[params[i]] = nums[i];
      return evaluateAst(ast, ctx);
    },
    evaluateBatch: (inputs, count = null, outBuffer = null) => {
      const n = count != null ? count : inputs.length;
      const out = outBuffer instanceof Float64Array && outBuffer.length >= n
        ? outBuffer
        : new Float64Array(n);
      for (let i = 0; i < n; i += 1) {
        out[i] = Number(evaluate(inputs[i]));
      }
      return out;
    },
  };
}

export function clearWasmCache() {
  MODULE_CACHE.clear();
}

export function getWasmCacheStats() {
  return { size: MODULE_CACHE.size, maxSize: MAX_CACHE_ENTRIES };
}
