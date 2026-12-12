import { config } from '../config/env.js';
import { eventBus } from './eventBus.js';
import { ruleEngine } from './ruleEngine.js';

/**
 * Normalizes a raw telemetry event into the canonical structure expected by
 * both MongoDB time-series storage and the compiled RxJS rule pipelines.
 */
export function normalizePoint(point, { defaultSource = 'simulator' } = {}) {
  if (!point || typeof point !== 'object' || Array.isArray(point)) {
    return null;
  }

  const timestamp = point.timestamp ? new Date(point.timestamp) : new Date();
  const deviceId = point.deviceId ?? point?.metadata?.deviceId;
  const metric = point.metric ?? point?.metadata?.metric;
  const rawValue = point.value;

  if (
    rawValue === null ||
    rawValue === undefined ||
    (typeof rawValue === 'string' && rawValue.trim() === '')
  ) {
    return null;
  }

  const value = Number(rawValue);
  if (
    !deviceId ||
    !String(deviceId).trim() ||
    !metric ||
    !String(metric).trim() ||
    !Number.isFinite(value) ||
    Number.isNaN(timestamp.getTime())
  ) {
    return null;
  }

  return {
    timestamp,
    value,
    metadata: {
      deviceId: String(deviceId).trim(),
      metric: String(metric).trim(),
      unit: point.unit ?? point?.metadata?.unit ?? '',
      source: point.source ?? point?.metadata?.source ?? defaultSource,
      tags: Array.isArray(point.tags) ? point.tags : point?.metadata?.tags ?? [],
    },
  };
}

/**
 * Converts a normalized telemetry document to the flattened realtime frame shape
 * consumed by WebSocket dashboard clients.
 */
export function toRealtimePoint(doc) {
  return {
    timestamp: doc.timestamp instanceof Date ? doc.timestamp.toISOString() : doc.timestamp,
    deviceId: doc.metadata.deviceId,
    metric: doc.metadata.metric,
    value: doc.value,
    unit: doc.metadata.unit,
    source: doc.metadata.source,
  };
}

/**
 * Validates and normalizes a single telemetry point or batch payload.
 */
export function normalizeTelemetryBatch(
  payload,
  { defaultSource = 'simulator', limit = config.ingestBatchLimit } = {}
) {
  const points = Array.isArray(payload) ? payload : [payload];

  if (points.length === 0) {
    return { ok: false, status: 400, error: 'Telemetry payload is empty' };
  }
  if (points.length > limit) {
    return { ok: false, status: 413, error: `Batch exceeds limit of ${limit}` };
  }

  const docs = points.map((point) => normalizePoint(point, { defaultSource })).filter(Boolean);
  if (docs.length === 0) {
    return { ok: false, status: 400, error: 'No valid telemetry points found in payload' };
  }

  return {
    ok: true,
    docs,
    accepted: docs.length,
    rejected: points.length - docs.length,
    total: points.length,
  };
}

/**
 * Pushes normalized telemetry points into every active RxJS rule pipeline in memory
 * and broadcasts the telemetry batch on the internal event bus.
 */
export function evaluateTelemetryDocs(
  docs,
  { totalInput = docs.length, transport = 'http' } = {}
) {
  const evaluation = ruleEngine.pushBatch(docs);
  const rejected = Math.max(0, totalInput - docs.length);
  const receivedAt = new Date().toISOString();

  eventBus.emit('telemetry', {
    points: docs.map(toRealtimePoint),
    accepted: docs.length,
    rejected,
    evaluated: evaluation.evaluations,
    activeRules: evaluation.rules,
    transport,
    receivedAt,
  });

  return {
    ok: true,
    accepted: docs.length,
    rejected,
    evaluated: evaluation.evaluations,
    pointsEvaluated: evaluation.points,
    activeRules: evaluation.rules,
    ruleActive: evaluation.rules > 0,
    transport,
    receivedAt,
  };
}

/**
 * Normalizes incoming telemetry (e.g. from a WebSocket frame) and evaluates it
 * directly in memory against all active compiled RxJS pipelines.
 */
export function evaluateLiveTelemetry(
  payload,
  { defaultSource = 'websocket', transport = 'websocket', limit = config.ingestBatchLimit } = {}
) {
  const normalized = normalizeTelemetryBatch(payload, { defaultSource, limit });
  if (!normalized.ok) {
    return normalized;
  }

  return evaluateTelemetryDocs(normalized.docs, {
    totalInput: normalized.total,
    transport,
  });
}
