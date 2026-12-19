import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { Subject } from 'rxjs';
import { compileGraph } from '../compiler/graphCompiler.js';

/**
 * Owns every active compiled RxJS pipeline.
 *
 * Each activation produces an independent runtime keyed by its saved graph id
 * (or a generated id for ad-hoc canvas rules). Telemetry ingestion fans the
 * same points out to all runtimes, so many rules can evaluate concurrently.
 */
class RuleEngine extends EventEmitter {
  constructor() {
    super();
    this.runtimes = new Map();
    this.telemetry$ = new Subject();
    this.telemetrySubscription = this.connectStream(this.telemetry$);
  }

  isActive() {
    return this.runtimes.size > 0;
  }

  count() {
    return this.runtimes.size;
  }

  compile(input) {
    return compileGraph(input);
  }

  static runtimeIdFor(meta = {}) {
    if (meta.runtimeId) return String(meta.runtimeId);
    if (meta.graphId) return `graph:${String(meta.graphId)}`;
    return `adhoc:${randomUUID()}`;
  }

  activate(input, meta = {}) {
    const result = compileGraph(input);
    if (!result.ok) {
      return { ...result, activated: false, status: this.getStatus() };
    }

    const runtimeId = RuleEngine.runtimeIdFor(meta);

    // Re-activating a saved graph replaces its previous runtime silently.
    if (this.runtimes.has(runtimeId)) {
      this.stop(runtimeId, { emit: false });
    }

    const runtime = result.runtimeFactory();
    const actionSubscription = runtime.actions$.subscribe({
      next: (action) => this.emit('alert', {
        ...action,
        runtimeId,
        graphId: meta.graphId != null ? String(meta.graphId) : null,
        ruleName: meta.name || action.label || 'Rule',
        ownerId: meta.ownerId != null ? String(meta.ownerId) : null,
        ownerEmail: meta.ownerEmail || null,
      }),
      error: (error) => this.emit('runtime.error', { runtimeId, error }),
    });
    const traceSubscription = runtime.traces$.subscribe({
      next: (trace) => this.emit('trace', {
        kind: 'node',
        runtimeId,
        graphId: meta.graphId != null ? String(meta.graphId) : null,
        ownerId: meta.ownerId != null ? String(meta.ownerId) : null,
        nodeId: trace.nodeId,
        nodeType: trace.type,
        at: trace.at,
        value: trace.event?.value,
        metric: trace.event?.metric,
        unit: trace.event?.unit,
        deviceId: trace.event?.deviceId,
      }),
    });
    const edgeTraceSubscription = runtime.edgeTraces$.subscribe({
      next: (trace) => this.emit('trace', {
        kind: 'edge',
        runtimeId,
        graphId: meta.graphId != null ? String(meta.graphId) : null,
        ownerId: meta.ownerId != null ? String(meta.ownerId) : null,
        edgeId: trace.edgeId,
        sourceId: trace.sourceId,
        targetId: trace.targetId,
        at: trace.at,
        value: trace.event?.value,
        metric: trace.event?.metric,
        unit: trace.event?.unit,
        deviceId: trace.event?.deviceId,
      }),
    });
    const errorSubscription = runtime.errors$.subscribe({
      next: (error) => this.emit('runtime.error', { runtimeId, error }),
    });

    this.runtimes.set(runtimeId, {
      runtimeId,
      graphId: meta.graphId != null ? String(meta.graphId) : null,
      name: String(meta.name || 'Ad-hoc rule'),
      ownerId: meta.ownerId != null ? String(meta.ownerId) : null,
      ownerEmail: meta.ownerEmail || null,
      compiled: result,
      runtime,
      actionSubscription,
      traceSubscription,
      edgeTraceSubscription,
      errorSubscription,
      activatedAt: new Date().toISOString(),
    });

    const status = this.getStatus();
    this.emit('activated', status);
    return { ...result, activated: true, runtimeId, status };
  }

  stop(runtimeId, { emit = true } = {}) {
    const key = String(runtimeId);
    const record = this.runtimes.get(key);
    if (!record) return false;

    try { record.actionSubscription?.unsubscribe(); } catch {}
    try { record.traceSubscription?.unsubscribe(); } catch {}
    try { record.edgeTraceSubscription?.unsubscribe(); } catch {}
    try { record.errorSubscription?.unsubscribe(); } catch {}
    try { record.runtime.destroy(); } catch {}
    this.runtimes.delete(key);

    if (emit) {
      this.emit('deactivated', this.getStatus());
    }
    return true;
  }

  stopAll({ emit = true } = {}) {
    let stopped = 0;
    for (const runtimeId of [...this.runtimes.keys()]) {
      if (this.stop(runtimeId, { emit: false })) stopped += 1;
    }
    if (emit && stopped > 0) {
      this.emit('deactivated', this.getStatus());
    }
    return stopped;
  }

  getRule(runtimeId) {
    return this.runtimes.get(String(runtimeId)) || null;
  }

  push(point, targetNodeId = null) {
    if (this.runtimes.size === 0) {
      return { rules: 0, delivered: 0 };
    }

    let delivered = 0;
    for (const record of this.runtimes.values()) {
      try {
        record.runtime.push(point, targetNodeId);
        delivered += 1;
      } catch (error) {
        this.emit('runtime.error', { runtimeId: record.runtimeId, error });
      }
    }
    return { rules: this.runtimes.size, delivered };
  }

  pushBatch(points, targetNodeId = null) {
    if (this.runtimes.size === 0) {
      return { points: 0, rules: 0, evaluations: 0 };
    }

    let pointsPushed = 0;
    for (const point of points) {
      const result = this.push(point, targetNodeId);
      if (result.delivered > 0) pointsPushed += 1;
    }

    return {
      points: pointsPushed,
      rules: this.runtimes.size,
      evaluations: pointsPushed * this.runtimes.size,
    };
  }

  /**
   * Connects an RxJS Observable stream of incoming telemetry points or batches
   * directly to every active compiled pipeline for in-memory evaluation.
   */
  connectStream(stream$) {
    if (!stream$ || typeof stream$.subscribe !== 'function') {
      throw new TypeError('Stream must be an RxJS-compatible Observable');
    }

    return stream$.subscribe({
      next: (payload) => {
        if (Array.isArray(payload)) {
          this.pushBatch(payload);
        } else if (payload && Array.isArray(payload.points)) {
          this.pushBatch(payload.points);
        } else if (payload && typeof payload === 'object') {
          this.push(payload);
        }
      },
      error: (error) => this.emit('runtime.error', { runtimeId: 'stream', error }),
    });
  }

  getMetrics() {
    const runtimes = {};
    let totalEvaluations = 0;
    let totalErrors = 0;
    for (const [runtimeId, record] of this.runtimes.entries()) {
      const m = record.runtime.getMetrics?.() || { totalEvaluations: 0, totalErrors: 0, avgLatencyUs: 0, nodes: {} };
      totalEvaluations += m.totalEvaluations;
      totalErrors += m.totalErrors;
      runtimes[runtimeId] = {
        name: record.name,
        graphId: record.graphId,
        engines: record.compiled?.compiled?.engines || ['rxjs'],
        ...m,
      };
    }
    return {
      activeRules: this.runtimes.size,
      totalEvaluations,
      totalErrors,
      runtimes,
    };
  }

  getStatus() {
    const rules = [...this.runtimes.values()].map((record) => ({
      runtimeId: record.runtimeId,
      graphId: record.graphId,
      name: record.name,
      ownerId: record.ownerId,
      ownerEmail: record.ownerEmail,
      activatedAt: record.activatedAt,
      nodeCount: record.runtime.nodeIds.length,
      engines: record.compiled?.compiled?.engines || ['rxjs'],
      metrics: record.runtime.getMetrics?.() || null,
      summary: record.compiled.summary,
      activeGraph: {
        nodeIds: record.runtime.nodeIds,
        sourceNodeIds: record.runtime.sourceNodeIds,
        actionNodeIds: record.runtime.actionNodeIds,
      },
    }));

    const first = rules[0] || null;
    return {
      active: rules.length > 0,
      count: rules.length,
      rules,
      // Convenience mirror of the first rule for older clients.
      activatedAt: first?.activatedAt || null,
      summary: first?.summary || null,
      activeGraph: first?.activeGraph || null,
    };
  }
}

export const ruleEngine = new RuleEngine();
