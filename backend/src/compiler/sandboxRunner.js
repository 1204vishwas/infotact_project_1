/**
 * Sandboxed Custom Script Runner for user-defined multi-statement JS rules.
 *
 * Security & Resilience layers:
 *   1. Static pre-scan blocking forbidden globals/keywords (comments & strings stripped).
 *   2. Isolated `node:vm` context with `codeGeneration: { strings: false, wasm: false }`
 *      and null-prototype global object with minimal frozen pure helpers.
 *   3. Cross-realm boundary cloning: event/state enter & leave as pure JSON data so
 *      host object prototypes never leak into user scripts.
 *   4. Hard CPU execution timeout per invocation (`timeoutMs`, clamped 1–250ms).
 *   5. Payload & persistent state byte-size caps.
 *   6. Consecutive-error circuit breaker protecting high-velocity streams.
 *   7. Optional `worker_threads` execution (`runScriptInWorker`) for hard event-loop isolation.
 */

import vm from 'node:vm';
import { Worker } from 'node:worker_threads';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

export const MAX_SCRIPT_LENGTH = 8192;
export const DEFAULT_TIMEOUT_MS = 15;
export const MAX_TIMEOUT_MS = 250;
export const DEFAULT_MAX_STATE_BYTES = 65536;
export const DEFAULT_MAX_OUTPUT_BYTES = 65536;
export const DEFAULT_MAX_ERRORS = 10;

const BLOCKED_IDENTIFIERS = [
  'process',
  'require',
  'module',
  'exports',
  'globalThis',
  'global',
  'Buffer',
  'eval',
  'Function',
  'WebAssembly',
  'Proxy',
  'Reflect',
  'Atomics',
  'SharedArrayBuffer',
  'fetch',
  'setTimeout',
  'setInterval',
  'setImmediate',
  'queueMicrotask',
  '__proto__',
  'constructor',
  'prototype',
  '__filename',
  '__dirname',
];

const BLOCKED_KEYWORDS_REGEX = /\b(?:import|export|class|async|await|with|debugger)\b/;
const BLOCKED_IDENT_REGEX = new RegExp(`\\b(?:${BLOCKED_IDENTIFIERS.join('|')})\\b`);

const BLOCKED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const WORKER_PATH = path.join(__dirname, 'sandboxWorker.js');

/**
 * Strips comments and string/template literal contents so static scans
 * do not raise false positives on alert message text.
 */
function stripStringsAndComments(code) {
  let out = '';
  let i = 0;
  const len = code.length;

  while (i < len) {
    const ch = code[i];
    const next = code[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && code[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(code[i] === '*' && code[i + 1] === '/')) i += 1;
      i += 2;
      out += ' ';
      continue;
    }

    // Single or double quoted string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      while (i < len) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      out += '""';
      continue;
    }

    // Template literal (preserve ${...} expressions for inspection)
    if (ch === '`') {
      i += 1;
      out += '""';
      while (i < len) {
        if (code[i] === '\\') {
          i += 2;
          continue;
        }
        if (code[i] === '$' && code[i + 1] === '{') {
          i += 2;
          let depth = 1;
          while (i < len && depth > 0) {
            if (code[i] === '{') depth += 1;
            else if (code[i] === '}') depth -= 1;
            if (depth > 0) out += code[i];
            i += 1;
          }
          continue;
        }
        if (code[i] === '`') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Validates user-defined script source code for syntax and forbidden constructs.
 */
export function validateScript(code) {
  const errors = [];
  if (typeof code !== 'string') {
    return { ok: false, errors: ['Script code must be a string'] };
  }
  const trimmed = code.trim();
  if (!trimmed) {
    return { ok: false, errors: ['Script code cannot be empty'] };
  }
  if (trimmed.length > MAX_SCRIPT_LENGTH) {
    return {
      ok: false,
      errors: [`Script exceeds maximum length of ${MAX_SCRIPT_LENGTH} characters`],
    };
  }

  const cleaned = stripStringsAndComments(trimmed);

  const kwMatch = cleaned.match(BLOCKED_KEYWORDS_REGEX);
  if (kwMatch) {
    errors.push(`Forbidden keyword "${kwMatch[0]}" is not allowed in sandboxed scripts`);
  }

  const idMatch = cleaned.match(BLOCKED_IDENT_REGEX);
  if (idMatch) {
    errors.push(`Forbidden identifier "${idMatch[0]}" is not allowed in sandboxed scripts`);
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  // Syntax check via vm.Script (parses without executing)
  const wrapped = `"use strict";\n(function(event, state) {\n${trimmed}\n})`;
  try {
    new vm.Script(wrapped, { filename: 'nexusflow-rule.js' });
  } catch (err) {
    return { ok: false, errors: [`Script syntax error: ${err.message}`] };
  }

  return { ok: true, errors: [] };
}

function safeCloneJson(value, maxBytes, label) {
  let serialized;
  try {
    serialized = JSON.stringify(value, (key, val) => {
      if (BLOCKED_KEYS.has(key)) return undefined;
      if (typeof val === 'number' && !Number.isFinite(val)) return null;
      if (typeof val === 'bigint') return val.toString();
      if (typeof val === 'function' || typeof val === 'symbol') return undefined;
      return val;
    });
  } catch (err) {
    throw new Error(`Failed to serialize ${label}: ${err.message}`);
  }
  if (serialized === undefined) return undefined;
  if (serialized.length > maxBytes) {
    throw new Error(`${label} exceeds maximum size of ${maxBytes} bytes`);
  }
  return JSON.parse(serialized);
}

function createSandboxContext() {
  const sandbox = Object.create(null);

  const context = vm.createContext(sandbox, {
    name: 'nexusflow-rule-sandbox',
    codeGeneration: {
      strings: false,
      wasm: false,
    },
  });

  // Freeze safe pure utilities inside the VM realm itself (no host prototypes!)
  vm.runInContext(
    `"use strict";
    Object.freeze(Math);
    Object.freeze(JSON);
    globalThis.__runRule = null;
    `,
    context,
    { timeout: 50 }
  );

  return context;
}

/**
 * Compiles a user-defined JS rule into a stateful, timeout-enforced,
 * circuit-broken sandbox runner.
 *
 * Script contract:
 *   Receives `(event, state)`.
 *   - Return `false` or `null` to drop/filter the event.
 *   - Return `true` or `undefined` to pass the event unchanged.
 *   - Return a number to replace `event.value`.
 *   - Return an object to merge/replace the event (optional `.state` updates persistent state).
 */
export function compileSandboxedScript(code, options = {}) {
  const validation = validateScript(code);
  if (!validation.ok) {
    return {
      ok: false,
      errors: validation.errors,
      engine: 'vm-sandbox',
      execute: null,
      getStats: null,
      resetState: null,
      resetCircuit: null,
      destroy: null,
    };
  }

  const trimmed = String(code).trim();
  const timeoutMs = Math.max(1, Math.min(Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
  const maxStateBytes = Math.max(1024, Number(options.maxStateBytes) || DEFAULT_MAX_STATE_BYTES);
  const maxOutputBytes = Math.max(1024, Number(options.maxOutputBytes) || DEFAULT_MAX_OUTPUT_BYTES);
  const maxErrors = Math.max(1, Number(options.maxErrors) || DEFAULT_MAX_ERRORS);

  const context = createSandboxContext();

  // Compile user body into a realm-local function stored inside the context
  const fnScript = new vm.Script(
    `"use strict";
    (function(event, state) {
      ${trimmed}
    })`,
    { filename: 'nexusflow-rule.js' }
  );
  const userFn = fnScript.runInContext(context, { timeout: timeoutMs });

  // Use a dedicated invocation script that parses JSON arguments inside the VM realm
  // so host objects and prototypes never enter the sandbox.
  context.__userFn = userFn;
  context.__evtJson = '{}';
  context.__stateJson = '{}';

  const invokeScript = new vm.Script(
    `"use strict";
    (function() {
      const __evt = JSON.parse(__evtJson);
      const __st = JSON.parse(__stateJson);
      const __res = __userFn(__evt, __st);
      return JSON.stringify({ result: __res === undefined ? null : __res, hasResult: __res !== undefined, state: __st });
    })()`,
    { filename: 'nexusflow-rule-invoke.js' }
  );

  let stateJson = '{}';
  let executions = 0;
  let errors = 0;
  let consecutiveErrors = 0;
  let circuitOpen = false;
  let lastError = null;
  let destroyed = false;

  const execute = (event = {}) => {
    if (destroyed) {
      throw new Error('Cannot execute a destroyed sandbox runner');
    }
    if (circuitOpen) {
      return { ok: false, pass: false, circuitOpen: true, error: lastError || 'Circuit breaker open' };
    }

    executions += 1;

    try {
      const evtJson = JSON.stringify(event, (k, v) => {
        if (BLOCKED_KEYS.has(k)) return undefined;
        if (typeof v === 'number' && !Number.isFinite(v)) return null;
        if (typeof v === 'bigint') return v.toString();
        return v;
      }) || '{}';

      if (evtJson.length > maxOutputBytes) {
        throw new Error(`Input event exceeds sandbox limit of ${maxOutputBytes} bytes`);
      }

      context.__evtJson = evtJson;
      context.__stateJson = stateJson;

      const rawOutputJson = invokeScript.runInContext(context, { timeout: timeoutMs });
      if (typeof rawOutputJson !== 'string') {
        throw new Error('Sandbox produced invalid output');
      }
      if (rawOutputJson.length > maxOutputBytes + maxStateBytes) {
        throw new Error('Sandbox output exceeds memory cap');
      }

      const envelope = JSON.parse(rawOutputJson);
      const nextState = safeCloneJson(envelope.state ?? {}, maxStateBytes, 'script state');
      stateJson = JSON.stringify(nextState ?? {});

      consecutiveErrors = 0;

      if (!envelope.hasResult) {
        return { ok: true, pass: true, value: event, state: nextState };
      }

      const res = envelope.result;
      if (res === false || res === null) {
        return { ok: true, pass: false, value: null, state: nextState };
      }
      if (res === true) {
        return { ok: true, pass: true, value: event, state: nextState };
      }
      if (typeof res === 'number') {
        if (!Number.isFinite(res)) {
          throw new Error('Script returned a non-finite number');
        }
        return {
          ok: true,
          pass: true,
          value: { ...event, value: res },
          state: nextState,
        };
      }
      if (typeof res === 'object' && !Array.isArray(res)) {
        const sanitized = safeCloneJson(res, maxOutputBytes, 'script output');
        return {
          ok: true,
          pass: true,
          value: { ...event, ...sanitized },
          state: nextState,
        };
      }

      return { ok: true, pass: true, value: event, state: nextState };
    } catch (err) {
      errors += 1;
      consecutiveErrors += 1;
      lastError = err.message;
      if (consecutiveErrors >= maxErrors) {
        circuitOpen = true;
      }
      return { ok: false, pass: false, error: err.message, circuitOpen };
    }
  };

  return {
    ok: true,
    errors: [],
    engine: 'vm-sandbox',
    timeoutMs,
    maxErrors,
    execute,
    getStats: () => ({
      engine: 'vm-sandbox',
      executions,
      errors,
      consecutiveErrors,
      circuitOpen,
      lastError,
      stateBytes: stateJson.length,
      timeoutMs,
      maxErrors,
    }),
    resetState: () => {
      stateJson = '{}';
    },
    resetCircuit: () => {
      consecutiveErrors = 0;
      circuitOpen = false;
      lastError = null;
    },
    destroy: () => {
      destroyed = true;
      try {
        context.__userFn = null;
        context.__evtJson = '{}';
        context.__stateJson = '{}';
      } catch {}
    },
  };
}

/**
 * Executes a batch of events against a user script inside an isolated
 * Node.js Worker Thread with a hard termination deadline.
 * Keeps untrusted/heavy rules completely off the main event loop.
 */
export function runScriptInWorker(code, events = [], options = {}) {
  const timeoutMs = Math.max(1, Math.min(Number(options.timeoutMs) || DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS));
  const workerDeadlineMs = Math.max(
    100,
    Math.min(Number(options.workerDeadlineMs) || Math.max(500, timeoutMs * 10), 5000)
  );

  return new Promise((resolve) => {
    let settled = false;
    const worker = new Worker(WORKER_PATH, {
      workerData: {
        code,
        events: Array.isArray(events) ? events : [events],
        options: {
          timeoutMs,
          maxErrors: options.maxErrors ?? DEFAULT_MAX_ERRORS,
          maxStateBytes: options.maxStateBytes ?? DEFAULT_MAX_STATE_BYTES,
          maxOutputBytes: options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
        },
      },
    });

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker.terminate().catch(() => {});
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish({
        ok: false,
        engine: 'worker-sandbox',
        error: `Worker exceeded hard deadline of ${workerDeadlineMs}ms and was terminated`,
        results: [],
      });
    }, workerDeadlineMs);

    worker.once('message', (msg) => finish(msg));
    worker.once('error', (err) => {
      finish({
        ok: false,
        engine: 'worker-sandbox',
        error: err.message,
        results: [],
      });
    });
    worker.once('exit', (exitCode) => {
      if (!settled && exitCode !== 0) {
        finish({
          ok: false,
          engine: 'worker-sandbox',
          error: `Worker exited with code ${exitCode}`,
          results: [],
        });
      }
    });
  });
}
