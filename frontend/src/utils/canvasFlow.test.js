import test from 'node:test';
import assert from 'node:assert/strict';
import {
  computeNodeDepths,
  buildTraceWaves,
  buildLiveFlowWaves,
  evaluateLocalFlow,
} from './canvasFlow.js';

const sampleNodes = [
  { id: 'source-1', type: 'dataSource', data: { deviceId: 'turbine-01', metric: 'temperature' } },
  { id: 'math-1', type: 'mathOperation', data: { kind: 'movingAverage', windowSize: 2 } },
  { id: 'math-2', type: 'mathOperation', data: { kind: 'threshold', operator: '>', threshold: 80 } },
  { id: 'action-1', type: 'actionTrigger', data: { kind: 'sms', severity: 'critical' } },
];

const sampleEdges = [
  { id: 'e1', source: 'source-1', target: 'math-1' },
  { id: 'e2', source: 'math-1', target: 'math-2' },
  { id: 'e3', source: 'math-2', target: 'action-1' },
];

test('computeNodeDepths assigns monotonically increasing hop depths', () => {
  const depths = computeNodeDepths(sampleNodes, sampleEdges);
  assert.equal(depths.get('source-1'), 0);
  assert.equal(depths.get('math-1'), 1);
  assert.equal(depths.get('math-2'), 2);
  assert.equal(depths.get('action-1'), 3);
});

test('evaluateLocalFlow blocks downstream edges when threshold fails and passes when exceeded', () => {
  const below = evaluateLocalFlow(sampleNodes, sampleEdges, [
    { deviceId: 'turbine-01', metric: 'temperature', value: 70 },
  ]);
  assert.equal(below.actions.length, 0);
  assert.equal(below.edgeTraces.some((e) => e.edgeId === 'e2'), true);
  assert.equal(below.edgeTraces.some((e) => e.edgeId === 'e3'), false);

  const above = evaluateLocalFlow(sampleNodes, sampleEdges, [
    { deviceId: 'turbine-01', metric: 'temperature', value: 95 },
    { deviceId: 'turbine-01', metric: 'temperature', value: 95 },
  ]);
  assert.equal(above.actions.length, 2);
  assert.equal(above.edgeTraces.some((e) => e.edgeId === 'e3'), true);
});

test('buildTraceWaves orders node and edge waves and flags filtered nodes', () => {
  const below = evaluateLocalFlow(sampleNodes, sampleEdges, [
    { deviceId: 'turbine-01', metric: 'temperature', value: 70 },
  ]);
  const waves = buildTraceWaves(sampleNodes, sampleEdges, below, { stepDelayMs: 100 });
  assert.equal(waves[0].delayMs, 0);
  assert.equal(waves[0].nodes[0].nodeId, 'source-1');
  assert.equal(waves[1].edges[0].edgeId, 'e1');

  const filteredWave = waves.find((w) => w.nodes.some((n) => n.nodeId === 'math-2'));
  assert.ok(filteredWave);
  assert.equal(filteredWave.nodes[0].status, 'filtered');
});

test('buildLiveFlowWaves converts live WS flow.trace payload into waves', () => {
  const waves = buildLiveFlowWaves(sampleNodes, sampleEdges, {
    nodes: [
      { nodeId: 'source-1', nodeType: 'dataSource', count: 1, lastValue: 88, metric: 'temperature', unit: 'C' },
      { nodeId: 'math-1', nodeType: 'mathOperation', count: 1, lastValue: 88 },
    ],
    edges: [
      { edgeId: 'e1', sourceId: 'source-1', targetId: 'math-1', count: 1, lastValue: 88, metric: 'temperature', unit: 'C' },
    ],
  });
  assert.ok(waves.length >= 2);
  assert.equal(waves[0].nodes[0].nodeId, 'source-1');
  assert.equal(waves[1].edges[0].edgeId, 'e1');
});
