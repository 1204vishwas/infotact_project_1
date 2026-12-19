import { performance } from 'node:perf_hooks';
import { simulateGraph, validateGraph } from '../compiler/graphCompiler.js';
import { compileExpression } from '../compiler/wasmCompiler.js';
import { runScriptInWorker, validateScript } from '../compiler/sandboxRunner.js';
import { ruleEngine } from '../services/ruleEngine.js';

function compileResponse(result, { activated = false } = {}) {
  return {
    ok: true,
    errors: [],
    warnings: result.warnings,
    summary: result.summary,
    compiled: result.compiled,
    activated,
    runtimeId: activated ? result.runtimeId : null,
    activeGraph: activated ? result.status?.activeGraph ?? null : null,
    status: activated ? result.status : null,
  };
}

export async function validateGraphHandler(req, res) {
  try {
    const result = validateGraph(req.body?.graph ?? req.body);
    return res.json({
      ok: result.ok,
      errors: result.errors,
      warnings: result.warnings,
      summary: result.summary,
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to validate graph', detail: error.message });
  }
}

export async function compileGraphHandler(req, res) {
  try {
    const input = req.body?.graph ?? req.body;
    const shouldActivate = Boolean(req.body?.activate);

    if (shouldActivate) {
      if (!req.user) {
        return res.status(401).json({ error: 'Authentication required to activate a rule' });
      }

      const result = ruleEngine.activate(input, {
        graphId: req.body?.graphId,
        name: req.body?.name,
        ownerId: req.user.id,
        ownerEmail: req.user.email,
      });

      if (!result.ok) {
        return res.status(400).json({
          ok: false,
          errors: result.errors,
          warnings: result.warnings,
          summary: result.summary,
        });
      }
      return res.json(compileResponse(result, { activated: true }));
    }

    const result = ruleEngine.compile(input);
    if (!result.ok) {
      return res.status(400).json({
        ok: false,
        errors: result.errors,
        warnings: result.warnings,
        summary: result.summary,
      });
    }
    return res.json(compileResponse(result, { activated: false }));
  } catch (error) {
    return res.status(500).json({ error: 'Failed to compile graph', detail: error.message });
  }
}

export async function simulateGraphHandler(req, res) {
  try {
    const input = req.body?.graph ?? req.body;
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    const result = simulateGraph(input, events, { traceLimit: req.body?.traceLimit });
    if (!result.ok) {
      return res.status(400).json(result);
    }
    return res.json(result);
  } catch (error) {
    return res.status(500).json({ error: 'Failed to simulate graph', detail: error.message });
  }
}

export async function getActiveGraphHandler(_req, res) {
  return res.json(ruleEngine.getStatus());
}

export async function deactivateGraphHandler(req, res) {
  const runtimeId = req.body?.runtimeId ? String(req.body.runtimeId) : null;
  const stopAll = Boolean(req.body?.all) || !runtimeId;

  const deactivated = stopAll
    ? ruleEngine.stopAll()
    : (ruleEngine.stop(runtimeId) ? 1 : 0);

  return res.json({
    ok: true,
    deactivated,
    active: ruleEngine.isActive(),
    status: ruleEngine.getStatus(),
  });
}

export async function getGraphMetricsHandler(_req, res) {
  return res.json(ruleEngine.getMetrics());
}

export async function compileExpressionHandler(req, res) {
  const expression = req.body?.expression;
  const forceAst = Boolean(req.body?.forceAst);
  const sampleEvent = req.body?.event && typeof req.body.event === 'object' ? req.body.event : null;

  try {
    const compiled = compileExpression(expression, { forceAst });
    const result = sampleEvent ? compiled.evaluate(sampleEvent) : undefined;
    return res.json({
      ok: true,
      expression: compiled.source,
      engine: compiled.engine,
      wasmBytes: compiled.wasmBytes,
      imports: compiled.imports,
      params: compiled.params,
      wasmCompatible: compiled.analysis.wasmCompatible,
      wasmIncompatibilityReason: compiled.analysis.wasmIncompatibilityReason,
      ...(sampleEvent ? { sampleResult: result } : {}),
    });
  } catch (error) {
    return res.status(400).json({
      ok: false,
      errors: [error.message],
    });
  }
}

export async function validateScriptHandler(req, res) {
  const code = req.body?.code;
  const events = Array.isArray(req.body?.events) ? req.body.events.slice(0, 100) : null;
  const validation = validateScript(code);
  if (!validation.ok) {
    return res.status(400).json({ ok: false, errors: validation.errors });
  }

  if (!events || events.length === 0) {
    return res.json({ ok: true, errors: [], engine: 'vm-sandbox' });
  }

  const outcome = await runScriptInWorker(code, events, {
    timeoutMs: req.body?.timeoutMs,
    maxErrors: req.body?.maxErrors,
  });
  return res.status(outcome.ok ? 200 : 400).json(outcome);
}

export async function benchmarkExpressionHandler(req, res) {
  const expression = String(req.body?.expression || 'value > 80 && delta > 5 ? value * 1.15 : value * 0.95');
  const iterations = Math.max(1000, Math.min(Number(req.body?.iterations) || 50000, 500000));

  try {
    const wasmCompiled = compileExpression(expression);
    const astCompiled = compileExpression(expression, { forceAst: true });
    const params = wasmCompiled.params;
    const paramCount = params.length;

    const flatInputs = new Float64Array(iterations * Math.max(1, paramCount));
    const events = new Array(iterations);
    for (let i = 0; i < iterations; i += 1) {
      const evt = {};
      for (let p = 0; p < paramCount; p += 1) {
        const val = 20 + ((i * 7 + p * 13) % 100);
        evt[params[p]] = val;
        flatInputs[i * paramCount + p] = val;
      }
      events[i] = evt;
    }

    const results = {};

    // WASM batch linear-memory benchmark
    if (wasmCompiled.engine === 'wasm') {
      const outBuf = new Float64Array(iterations);
      const t0 = performance.now();
      wasmCompiled.evaluateBatch(flatInputs, iterations, outBuf);
      const batchMs = performance.now() - t0;
      results.wasmBatch = {
        engine: 'wasm-batch',
        wasmBytes: wasmCompiled.wasmBytes,
        iterations,
        durationMs: Number(batchMs.toFixed(3)),
        opsPerSec: Math.round(iterations / (Math.max(batchMs, 0.001) / 1000)),
        avgLatencyNs: Number(((batchMs * 1e6) / iterations).toFixed(2)),
      };

      // WASM scalar benchmark
      const t1 = performance.now();
      let sink = 0;
      for (let i = 0; i < iterations; i += 1) {
        sink += wasmCompiled.evaluate(events[i]);
      }
      const scalarMs = performance.now() - t1;
      results.wasmScalar = {
        engine: 'wasm-scalar',
        iterations,
        durationMs: Number(scalarMs.toFixed(3)),
        opsPerSec: Math.round(iterations / (Math.max(scalarMs, 0.001) / 1000)),
        avgLatencyNs: Number(((scalarMs * 1e6) / iterations).toFixed(2)),
        checksum: Number(sink.toFixed(2)),
      };
    }

    // Safe AST benchmark
    const t2 = performance.now();
    let astSink = 0;
    for (let i = 0; i < iterations; i += 1) {
      astSink += Number(astCompiled.evaluate(events[i]));
    }
    const astMs = performance.now() - t2;
    results.ast = {
      engine: 'ast',
      iterations,
      durationMs: Number(astMs.toFixed(3)),
      opsPerSec: Math.round(iterations / (Math.max(astMs, 0.001) / 1000)),
      avgLatencyNs: Number(((astMs * 1e6) / iterations).toFixed(2)),
      checksum: Number(astSink.toFixed(2)),
    };

    const speedup = results.wasmBatch && results.ast.durationMs > 0
      ? Number((results.ast.durationMs / Math.max(results.wasmBatch.durationMs, 0.001)).toFixed(2))
      : 1;

    return res.json({
      ok: true,
      expression: wasmCompiled.source,
      params,
      targetEngine: wasmCompiled.engine,
      speedupVsAst: speedup,
      results,
    });
  } catch (error) {
    return res.status(400).json({ ok: false, errors: [error.message] });
  }
}
