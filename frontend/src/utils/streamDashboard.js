/**
 * Pure stream aggregation, rolling-window buffering, and chart geometry helpers
 * for live WebSocket dashboards. Kept framework-free so they can be verified
 * directly with `node --test`.
 */

export const SERIES_PALETTE = [
  '#0f766e', // teal
  '#1d4ed8', // cobalt
  '#c94a18', // vermilion
  '#a16207', // ochre
  '#b91c1c', // crimson
  '#6d28d9', // plum
  '#15803d', // pine
  '#475569', // slate
];

/**
 * Normalizes either a flattened WebSocket telemetry point or a MongoDB
 * time-series Telemetry document into a uniform point object.
 */
export function normalizeStreamPoint(raw) {
  if (!raw || typeof raw !== 'object') return null;

  const deviceId = String(raw.deviceId ?? raw.metadata?.deviceId ?? '').trim();
  const metric = String(raw.metric ?? raw.metadata?.metric ?? '').trim();
  const value = Number(raw.value);

  if (!deviceId || !metric || !Number.isFinite(value)) {
    return null;
  }

  const tsCandidate = raw.timestamp ? new Date(raw.timestamp) : new Date();
  const timestampMs = Number.isNaN(tsCandidate.getTime()) ? Date.now() : tsCandidate.getTime();
  const unit = String(raw.unit ?? raw.metadata?.unit ?? '').trim();
  const source = String(raw.source ?? raw.metadata?.source ?? 'websocket').trim();

  return {
    key: `${deviceId}::${metric}`,
    deviceId,
    metric,
    value,
    unit,
    source,
    timestamp: new Date(timestampMs).toISOString(),
    timestampMs,
  };
}

/**
 * Appends incoming telemetry points to a chronological rolling window buffer,
 * preserving oldest -> newest order and capping total size.
 */
export function appendRollingPoints(existing = [], incoming = [], maxPoints = 240) {
  const safeMax = Math.max(1, Number(maxPoints) || 240);
  const normalizedIncoming = (Array.isArray(incoming) ? incoming : [incoming])
    .map(normalizeStreamPoint)
    .filter(Boolean);

  if (normalizedIncoming.length === 0) {
    return Array.isArray(existing) ? existing.slice(-safeMax) : [];
  }

  const combined = [...(Array.isArray(existing) ? existing : []), ...normalizedIncoming];
  combined.sort((a, b) => a.timestampMs - b.timestampMs);

  if (combined.length <= safeMax) {
    return combined;
  }
  return combined.slice(combined.length - safeMax);
}

/**
 * Discovers distinct deviceId::metric streams present in a buffer and assigns
 * deterministic palette colors.
 */
export function extractSeriesDescriptors(points = []) {
  const map = new Map();

  for (const point of points) {
    const p = point?.key ? point : normalizeStreamPoint(point);
    if (!p) continue;
    if (!map.has(p.key)) {
      const color = SERIES_PALETTE[map.size % SERIES_PALETTE.length];
      map.set(p.key, {
        key: p.key,
        deviceId: p.deviceId,
        metric: p.metric,
        unit: p.unit,
        label: `${p.deviceId} · ${p.metric}`,
        color,
        count: 0,
        latestValue: p.value,
      });
    }
    const entry = map.get(p.key);
    entry.count += 1;
    entry.latestValue = p.value;
    if (!entry.unit && p.unit) entry.unit = p.unit;
  }

  return [...map.values()];
}

/**
 * Computes summary KPI statistics for a set of chronological points and alerts.
 */
export function computeStreamStats(points = [], alerts = [], { now = Date.now(), rateWindowMs = 15000 } = {}) {
  const valid = points.filter((p) => p && Number.isFinite(p.value));
  if (valid.length === 0) {
    return {
      count: 0,
      latest: null,
      previous: null,
      delta: null,
      min: null,
      max: null,
      avg: null,
      unit: '',
      ratePerSec: 0,
      alertCount: Array.isArray(alerts) ? alerts.length : 0,
    };
  }

  let min = Infinity;
  let max = -Infinity;
  let sum = 0;
  let recentCount = 0;
  const cutoff = now - Math.max(1000, rateWindowMs);

  for (const p of valid) {
    if (p.value < min) min = p.value;
    if (p.value > max) max = p.value;
    sum += p.value;
    if (p.timestampMs >= cutoff) {
      recentCount += 1;
    }
  }

  const latestPoint = valid[valid.length - 1];
  const prevPoint = valid.length >= 2 ? valid[valid.length - 2] : null;
  const delta = prevPoint ? latestPoint.value - prevPoint.value : 0;

  return {
    count: valid.length,
    latest: latestPoint.value,
    previous: prevPoint ? prevPoint.value : null,
    delta,
    min,
    max,
    avg: sum / valid.length,
    unit: latestPoint.unit || '',
    ratePerSec: Number((recentCount / (Math.max(1000, rateWindowMs) / 1000)).toFixed(2)),
    alertCount: Array.isArray(alerts) ? alerts.length : 0,
  };
}

/**
 * Formats a timestamp concisely for chart axes and tooltips.
 */
export function formatAxisTime(timestampMs) {
  const date = new Date(timestampMs);
  if (Number.isNaN(date.getTime())) return '—';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/**
 * Builds an enriched time-series dataset for a single selected stream (or all points),
 * including a rolling moving-average overlay and step delta.
 */
export function buildSingleSeriesData(
  points = [],
  { seriesKey = 'all', maxPoints = 60, movingAvgWindow = 5 } = {}
) {
  const normalized = points
    .map((p) => (p?.key ? p : normalizeStreamPoint(p)))
    .filter(Boolean);

  const filtered =
    seriesKey && seriesKey !== 'all'
      ? normalized.filter((p) => p.key === seriesKey)
      : normalized;

  const sliced = filtered.slice(-Math.max(1, maxPoints));
  const win = Math.max(1, Number(movingAvgWindow) || 1);

  return sliced.map((point, index) => {
    const start = Math.max(0, index - win + 1);
    let sum = 0;
    for (let i = start; i <= index; i += 1) {
      sum += sliced[i].value;
    }
    const movingAvg = sum / (index - start + 1);
    const prev = index > 0 ? sliced[index - 1].value : point.value;

    return {
      ...point,
      index,
      timeLabel: formatAxisTime(point.timestampMs),
      movingAvg: Number(movingAvg.toFixed(3)),
      delta: Number((point.value - prev).toFixed(3)),
    };
  });
}

/**
 * Groups points into separate chronological series arrays for multi-stream
 * Canvas2D rendering, bounded by `maxPointsPerSeries`.
 */
export function buildMultiSeriesMap(points = [], { maxPointsPerSeries = 80, hiddenKeys = [] } = {}) {
  const hidden = new Set(hiddenKeys);
  const descriptors = extractSeriesDescriptors(points);
  const seriesMap = new Map();

  for (const desc of descriptors) {
    if (hidden.has(desc.key)) continue;
    seriesMap.set(desc.key, {
      ...desc,
      points: [],
    });
  }

  for (const raw of points) {
    const p = raw?.key ? raw : normalizeStreamPoint(raw);
    if (!p || hidden.has(p.key)) continue;
    const entry = seriesMap.get(p.key);
    if (entry) {
      entry.points.push(p);
    }
  }

  const cap = Math.max(2, maxPointsPerSeries);
  for (const entry of seriesMap.values()) {
    if (entry.points.length > cap) {
      entry.points = entry.points.slice(entry.points.length - cap);
    }
  }

  return [...seriesMap.values()];
}

/**
 * Extracts active threshold lines from React Flow canvas nodes so charts
 * automatically display rule thresholds alongside live telemetry.
 */
export function extractGraphThresholds(nodes = []) {
  if (!Array.isArray(nodes)) return [];
  const thresholds = [];

  for (const node of nodes) {
    if (!node || (node.type !== 'mathOperation' && node.type !== 'filter')) continue;
    const data = node.data || {};
    if (data.kind !== 'threshold' && data.operator === undefined) continue;

    const value = Number(data.threshold);
    if (Number.isFinite(value)) {
      thresholds.push({
        id: `${node.id}-primary`,
        label: data.label || `Threshold (${data.operator || '>'} ${value})`,
        value,
        operator: data.operator || '>',
        color: '#b91c1c',
      });
    }

    if (data.operator === 'between' || data.operator === 'outside') {
      const upper = Number(data.secondaryThreshold);
      if (Number.isFinite(upper)) {
        thresholds.push({
          id: `${node.id}-secondary`,
          label: `${data.label || 'Threshold'} Upper (${upper})`,
          value: upper,
          operator: data.operator,
          color: '#a16207',
        });
      }
    }
  }

  return thresholds;
}

/**
 * Computes a clean [min, max] Y-axis domain with padding and optional threshold
 * inclusion so lines never hug the top/bottom edges.
 */
export function computeNumericDomain(values = [], extraValues = []) {
  const finite = [...values, ...extraValues].filter((v) => Number.isFinite(v));
  if (finite.length === 0) return [0, 100];

  let min = Math.min(...finite);
  let max = Math.max(...finite);

  if (min === max) {
    const pad = Math.max(Math.abs(min) * 0.1, 5);
    return [Number((min - pad).toFixed(2)), Number((max + pad).toFixed(2))];
  }

  const span = max - min;
  const pad = span * 0.12;
  return [Number((min - pad).toFixed(2)), Number((max + pad).toFixed(2))];
}

/**
 * Buckets live WebSocket alerts into rolling time intervals broken down by severity.
 */
export function buildAlertHistogram(
  alerts = [],
  { bucketCount = 10, bucketMs = 30000, now = Date.now() } = {}
) {
  const safeBuckets = Math.max(1, bucketCount);
  const safeWidth = Math.max(1000, bucketMs);
  const endAligned = Math.ceil(now / safeWidth) * safeWidth;
  const startMs = endAligned - safeBuckets * safeWidth;

  const buckets = Array.from({ length: safeBuckets }, (_, idx) => {
    const bucketStart = startMs + idx * safeWidth;
    return {
      index: idx,
      startMs: bucketStart,
      endMs: bucketStart + safeWidth,
      label: formatAxisTime(bucketStart),
      critical: 0,
      warning: 0,
      info: 0,
      total: 0,
    };
  });

  for (const alert of alerts) {
    const rawTime = alert?.triggeredAt || alert?.createdAt;
    const ts = rawTime ? new Date(rawTime).getTime() : NaN;
    if (Number.isNaN(ts) || ts < startMs || ts >= endAligned) continue;

    const idx = Math.min(safeBuckets - 1, Math.max(0, Math.floor((ts - startMs) / safeWidth)));
    const severity = String(alert?.severity || 'critical').toLowerCase();
    const bucket = buckets[idx];
    if (severity === 'warning') bucket.warning += 1;
    else if (severity === 'info') bucket.info += 1;
    else bucket.critical += 1;
    bucket.total += 1;
  }

  return buckets;
}
