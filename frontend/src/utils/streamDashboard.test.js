import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeStreamPoint,
  appendRollingPoints,
  extractSeriesDescriptors,
  computeStreamStats,
  buildSingleSeriesData,
  buildMultiSeriesMap,
  extractGraphThresholds,
  computeNumericDomain,
  buildAlertHistogram,
} from './streamDashboard.js';

test('normalizeStreamPoint normalizes flattened WS frames and nested MongoDB docs', () => {
  const flat = normalizeStreamPoint({
    deviceId: 'turbine-01',
    metric: 'temperature',
    value: '84.5',
    unit: 'C',
    timestamp: '2026-12-14T10:00:00.000Z',
    source: 'websocket',
  });
  assert.equal(flat.key, 'turbine-01::temperature');
  assert.equal(flat.value, 84.5);
  assert.equal(flat.unit, 'C');
  assert.equal(flat.source, 'websocket');

  const nested = normalizeStreamPoint({
    timestamp: '2026-12-14T10:00:05.000Z',
    value: 12.3,
    metadata: { deviceId: 'pump-02', metric: 'vibration', unit: 'mm/s', source: 'ingest' },
  });
  assert.equal(nested.key, 'pump-02::vibration');
  assert.equal(nested.value, 12.3);
  assert.equal(nested.unit, 'mm/s');

  assert.equal(normalizeStreamPoint({ deviceId: '', metric: 'temp', value: 10 }), null);
  assert.equal(normalizeStreamPoint({ deviceId: 'd1', metric: 'temp', value: 'bad' }), null);
});

test('appendRollingPoints sorts chronologically and caps buffer at maxPoints', () => {
  const t1 = '2026-12-14T10:00:01.000Z';
  const t2 = '2026-12-14T10:00:02.000Z';
  const t3 = '2026-12-14T10:00:03.000Z';
  const t4 = '2026-12-14T10:00:04.000Z';

  let buf = appendRollingPoints([], [
    { deviceId: 'd1', metric: 'temp', value: 20, timestamp: t3 },
    { deviceId: 'd1', metric: 'temp', value: 10, timestamp: t1 },
  ], 3);
  assert.deepEqual(buf.map((p) => p.value), [10, 20]);

  buf = appendRollingPoints(buf, [
    { deviceId: 'd1', metric: 'temp', value: 15, timestamp: t2 },
    { deviceId: 'd1', metric: 'temp', value: 25, timestamp: t4 },
  ], 3);
  assert.deepEqual(buf.map((p) => p.value), [15, 20, 25]);
});

test('extractSeriesDescriptors and buildMultiSeriesMap group distinct streams with colors', () => {
  const pts = [
    { deviceId: 'turbine-01', metric: 'temperature', value: 80, unit: 'C', timestamp: '2026-12-14T10:00:00Z' },
    { deviceId: 'pump-02', metric: 'vibration', value: 4.1, unit: 'mm/s', timestamp: '2026-12-14T10:00:01Z' },
    { deviceId: 'turbine-01', metric: 'temperature', value: 82, unit: 'C', timestamp: '2026-12-14T10:00:02Z' },
  ];

  const descriptors = extractSeriesDescriptors(pts);
  assert.equal(descriptors.length, 2);
  assert.equal(descriptors[0].key, 'turbine-01::temperature');
  assert.equal(descriptors[0].count, 2);
  assert.equal(descriptors[0].latestValue, 82);
  assert.notEqual(descriptors[0].color, descriptors[1].color);

  const multi = buildMultiSeriesMap(pts, {
    maxPointsPerSeries: 10,
    hiddenKeys: ['pump-02::vibration'],
  });
  assert.equal(multi.length, 1);
  assert.equal(multi[0].points.length, 2);
});

test('buildSingleSeriesData calculates rolling moving average and step delta', () => {
  const pts = [
    { deviceId: 't1', metric: 'temp', value: 70, timestamp: '2026-12-14T10:00:00Z' },
    { deviceId: 't1', metric: 'temp', value: 80, timestamp: '2026-12-14T10:00:01Z' },
    { deviceId: 't1', metric: 'temp', value: 90, timestamp: '2026-12-14T10:00:02Z' },
    { deviceId: 'other', metric: 'temp', value: 999, timestamp: '2026-12-14T10:00:02Z' },
  ];

  const series = buildSingleSeriesData(pts, {
    seriesKey: 't1::temp',
    maxPoints: 10,
    movingAvgWindow: 3,
  });

  assert.equal(series.length, 3);
  assert.equal(series[0].movingAvg, 70);
  assert.equal(series[1].movingAvg, 75);
  assert.equal(series[1].delta, 10);
  assert.equal(series[2].movingAvg, 80);
});

test('computeStreamStats summarizes latest, delta, min, max, avg, and throughput rate', () => {
  const now = new Date('2026-12-14T10:00:10.000Z').getTime();
  const pts = appendRollingPoints([], [
    { deviceId: 't1', metric: 'temp', value: 70, unit: 'C', timestamp: '2026-12-14T10:00:01.000Z' },
    { deviceId: 't1', metric: 'temp', value: 85, unit: 'C', timestamp: '2026-12-14T10:00:05.000Z' },
    { deviceId: 't1', metric: 'temp', value: 95, unit: 'C', timestamp: '2026-12-14T10:00:09.000Z' },
  ]);

  const stats = computeStreamStats(pts, [{ id: 'a1' }], { now, rateWindowMs: 10000 });
  assert.equal(stats.count, 3);
  assert.equal(stats.latest, 95);
  assert.equal(stats.previous, 85);
  assert.equal(stats.delta, 10);
  assert.equal(stats.min, 70);
  assert.equal(stats.max, 95);
  assert.equal(Number(stats.avg.toFixed(2)), 83.33);
  assert.equal(stats.ratePerSec, 0.3);
  assert.equal(stats.alertCount, 1);
});

test('extractGraphThresholds extracts single and bounded thresholds from React Flow nodes', () => {
  const nodes = [
    { id: 'source-1', type: 'dataSource', data: { label: 'Sensor' } },
    { id: 'math-1', type: 'mathOperation', data: { kind: 'movingAverage', windowSize: 5 } },
    { id: 'math-2', type: 'mathOperation', data: { label: 'Overheat', kind: 'threshold', operator: '>', threshold: 80 } },
    { id: 'math-3', type: 'mathOperation', data: { label: 'Band', kind: 'threshold', operator: 'between', threshold: 20, secondaryThreshold: 60 } },
  ];

  const thresholds = extractGraphThresholds(nodes);
  assert.equal(thresholds.length, 3);
  assert.equal(thresholds[0].value, 80);
  assert.equal(thresholds[1].value, 20);
  assert.equal(thresholds[2].value, 60);
});

test('computeNumericDomain adds padding and handles flat series', () => {
  const flat = computeNumericDomain([50, 50, 50]);
  assert.ok(flat[0] < 50 && flat[1] > 50);

  const ranged = computeNumericDomain([10, 20], [30]);
  assert.ok(ranged[0] < 10 && ranged[1] > 30);
});

test('buildAlertHistogram buckets live alerts by time interval and severity', () => {
  const now = new Date('2026-12-14T10:05:00.000Z').getTime();
  const alerts = [
    { severity: 'critical', triggeredAt: '2026-12-14T10:04:40.000Z' },
    { severity: 'warning', triggeredAt: '2026-12-14T10:04:45.000Z' },
    { severity: 'info', triggeredAt: '2026-12-14T10:04:10.000Z' },
  ];

  const buckets = buildAlertHistogram(alerts, { bucketCount: 5, bucketMs: 30000, now });
  assert.equal(buckets.length, 5);
  assert.equal(buckets[4].critical, 1);
  assert.equal(buckets[4].warning, 1);
  assert.equal(buckets[4].total, 2);
  assert.equal(buckets[3].info, 1);
});
