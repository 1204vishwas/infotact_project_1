import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateLiveTelemetry,
  normalizePoint,
  normalizeTelemetryBatch,
} from './telemetryProcessor.js';
import { eventBus } from './eventBus.js';
import { ruleEngine } from './ruleEngine.js';

function buildThresholdGraph({ id = 'rule', deviceId = 'turbine-01', threshold = 80 } = {}) {
  return {
    version: 2,
    nodes: [
      {
        id: `${id}-src`,
        type: 'dataSource',
        position: { x: 0, y: 0 },
        data: { label: 'Sensor', deviceId, metric: 'temperature', unit: 'C' },
      },
      {
        id: `${id}-th`,
        type: 'mathOperation',
        position: { x: 200, y: 0 },
        data: { kind: 'threshold', operator: '>', threshold, field: 'value' },
      },
      {
        id: `${id}-act`,
        type: 'actionTrigger',
        position: { x: 400, y: 0 },
        data: { label: 'Alert', kind: 'alert', channel: 'alert', message: '{deviceId} {metric}={value}' },
      },
    ],
    edges: [
      { id: `${id}-e1`, source: `${id}-src`, target: `${id}-th` },
      { id: `${id}-e2`, source: `${id}-th`, target: `${id}-act` },
    ],
  };
}

test('normalizePoint validates required fields and rejects null/empty values', () => {
  assert.equal(normalizePoint(null), null);
  assert.equal(normalizePoint({ deviceId: 'd1', metric: 'temp', value: null }), null);
  assert.equal(normalizePoint({ deviceId: 'd1', metric: 'temp', value: '' }), null);
  assert.equal(normalizePoint({ deviceId: 'd1', metric: 'temp', value: '   ' }), null);
  assert.equal(normalizePoint({ deviceId: 'd1', metric: 'temp', value: Infinity }), null);
  assert.equal(normalizePoint({ deviceId: '  ', metric: 'temp', value: 10 }), null);

  const zero = normalizePoint({ deviceId: 'd1', metric: 'temp', value: 0 }, { defaultSource: 'websocket' });
  assert.ok(zero);
  assert.equal(zero.value, 0);
  assert.equal(zero.metadata.source, 'websocket');
  assert.equal(zero.metadata.deviceId, 'd1');
});

test('normalizeTelemetryBatch handles mixed valid/invalid points and batch limits', () => {
  const empty = normalizeTelemetryBatch([]);
  assert.equal(empty.ok, false);
  assert.equal(empty.status, 400);

  const overLimit = normalizeTelemetryBatch([{ deviceId: 'd1', metric: 'm', value: 1 }, { deviceId: 'd1', metric: 'm', value: 2 }], { limit: 1 });
  assert.equal(overLimit.ok, false);
  assert.equal(overLimit.status, 413);

  const mixed = normalizeTelemetryBatch([
    { deviceId: 'd1', metric: 'temperature', value: '42.5' },
    { deviceId: 'd1', metric: 'temperature', value: null },
  ], { defaultSource: 'websocket' });

  assert.equal(mixed.ok, true);
  assert.equal(mixed.accepted, 1);
  assert.equal(mixed.rejected, 1);
  assert.equal(mixed.docs[0].value, 42.5);
  assert.equal(mixed.docs[0].metadata.source, 'websocket');
});

test('evaluateLiveTelemetry evaluates active RxJS rules in memory and emits eventBus telemetry', () => {
  const alerts = [];
  const telemetryEvents = [];
  const onAlert = (alert) => alerts.push(alert);
  const onTelemetry = (evt) => telemetryEvents.push(evt);

  ruleEngine.on('alert', onAlert);
  eventBus.on('telemetry', onTelemetry);

  try {
    ruleEngine.activate(buildThresholdGraph({ id: 'proc', deviceId: 'turbine-01', threshold: 80 }), {
      graphId: 'proc-graph',
      name: 'Processor Rule',
      ownerId: 'user-1',
    });

    const result = evaluateLiveTelemetry([
      { deviceId: 'turbine-01', metric: 'temperature', value: 75, unit: 'C' },
      { deviceId: 'turbine-01', metric: 'temperature', value: 92.4, unit: 'C' },
    ]);

    assert.equal(result.ok, true);
    assert.equal(result.accepted, 2);
    assert.equal(result.rejected, 0);
    assert.equal(result.activeRules, 1);
    assert.equal(result.evaluated, 2);
    assert.equal(result.transport, 'websocket');

    assert.equal(alerts.length, 1);
    assert.equal(alerts[0].message, 'turbine-01 temperature=92.40');
    assert.equal(telemetryEvents.length, 1);
    assert.equal(telemetryEvents[0].points.length, 2);
    assert.equal(telemetryEvents[0].points[0].source, 'websocket');
  } finally {
    ruleEngine.off('alert', onAlert);
    eventBus.off('telemetry', onTelemetry);
    ruleEngine.stopAll({ emit: false });
  }
});
