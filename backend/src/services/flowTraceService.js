import { eventBus } from './eventBus.js';
import { ruleEngine } from './ruleEngine.js';

/**
 * Coalesces high-frequency RxJS node & edge execution traces per runtime over a
 * short micro-batch window and emits `flow.trace` frames on the eventBus so the
 * visual canvas can animate data flowing along wires without flooding WebSockets.
 */
export function initFlowTraceService({ flushMs = 35 } = {}) {
  const pendingByRuntime = new Map();
  let flushTimer = null;

  const flush = () => {
    flushTimer = null;
    if (pendingByRuntime.size === 0) return;

    const now = new Date().toISOString();
    for (const bucket of pendingByRuntime.values()) {
      const nodes = [...bucket.nodes.values()];
      const edges = [...bucket.edges.values()];
      if (nodes.length === 0 && edges.length === 0) continue;

      eventBus.emit('flow.trace', {
        runtimeId: bucket.runtimeId,
        graphId: bucket.graphId,
        ownerId: bucket.ownerId,
        at: now,
        nodes,
        edges,
      });
    }
    pendingByRuntime.clear();
  };

  const scheduleFlush = () => {
    if (flushMs <= 0) {
      flush();
      return;
    }
    if (flushTimer) return;
    flushTimer = setTimeout(flush, flushMs);
    flushTimer.unref?.();
  };

  const handleTrace = (trace) => {
    if (!trace || !trace.runtimeId) return;
    let bucket = pendingByRuntime.get(trace.runtimeId);
    if (!bucket) {
      bucket = {
        runtimeId: trace.runtimeId,
        graphId: trace.graphId ?? null,
        ownerId: trace.ownerId ?? null,
        nodes: new Map(),
        edges: new Map(),
      };
      pendingByRuntime.set(trace.runtimeId, bucket);
    }

    if (trace.kind === 'node' && trace.nodeId) {
      const prev = bucket.nodes.get(trace.nodeId);
      bucket.nodes.set(trace.nodeId, {
        nodeId: trace.nodeId,
        nodeType: trace.nodeType || prev?.nodeType || null,
        count: (prev?.count || 0) + 1,
        lastValue: trace.value ?? prev?.lastValue ?? null,
        metric: trace.metric ?? prev?.metric ?? null,
        unit: trace.unit ?? prev?.unit ?? null,
        deviceId: trace.deviceId ?? prev?.deviceId ?? null,
        lastAt: trace.at || new Date().toISOString(),
      });
      scheduleFlush();
      return;
    }

    if (trace.kind === 'edge' && trace.edgeId) {
      const prev = bucket.edges.get(trace.edgeId);
      bucket.edges.set(trace.edgeId, {
        edgeId: trace.edgeId,
        sourceId: trace.sourceId,
        targetId: trace.targetId,
        count: (prev?.count || 0) + 1,
        lastValue: trace.value ?? prev?.lastValue ?? null,
        metric: trace.metric ?? prev?.metric ?? null,
        unit: trace.unit ?? prev?.unit ?? null,
        deviceId: trace.deviceId ?? prev?.deviceId ?? null,
        lastAt: trace.at || new Date().toISOString(),
      });
      scheduleFlush();
    }
  };

  ruleEngine.on('trace', handleTrace);

  return () => {
    ruleEngine.off('trace', handleTrace);
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingByRuntime.clear();
  };
}
