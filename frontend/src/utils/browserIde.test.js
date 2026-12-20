import test from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateExpressionDsl,
  validateExpressionDsl,
} from './expressionDsl.js';
import {
  validateGraphLocal,
  compileGraphLocal,
  evaluateGraphWithTrace,
  autoLayoutGraph,
  createHistoryState,
  pushHistory,
  undoHistory,
  redoHistory,
  duplicateSelection,
  parseImportedGraph,
  loadLocalGraphs,
  saveLocalGraph,
  deleteLocalGraph,
  generateSyntheticPoint,
  interpolateTemplate,
} from './browserIde.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

test('expressionDsl evaluates arithmetic, ternary, logical, and builtin functions', () => {
  assert.equal(evaluateExpressionDsl('value * 2 + 10', { value: 15 }), 40);
  assert.ok(Math.abs(evaluateExpressionDsl('value > 80 ? value * 1.1 : value', { value: 100 }) - 110) < 1e-9);
  assert.equal(evaluateExpressionDsl('clamp(value, 0, 100)', { value: 145 }), 100);
  assert.equal(evaluateExpressionDsl('round(avg(value, 100), 1)', { value: 75 }), 87.5);
  assert.equal(evaluateExpressionDsl('upper(meta.zone) == "EAST" && value >= 50', {
    meta: { zone: 'east' },
    value: 60,
  }), true);
});

test('expressionDsl blocks prototype pollution and unknown functions', () => {
  assert.equal(validateExpressionDsl('__proto__.polluted').ok, false);
  assert.equal(validateExpressionDsl('obj.constructor.name').ok, false);
  assert.equal(validateExpressionDsl('eval("1+1")').ok, false);
  assert.equal(validateExpressionDsl('value + ').ok, false);
});

test('validateGraphLocal detects cycles, duplicate IDs, and bad expressions', () => {
  const cyclic = validateGraphLocal(
    [
      { id: 'a', type: 'mathOperation', data: { kind: 'passthrough' } },
      { id: 'b', type: 'mathOperation', data: { kind: 'passthrough' } },
    ],
    [
      { id: 'e1', source: 'a', target: 'b' },
      { id: 'e2', source: 'b', target: 'a' },
    ]
  );
  assert.equal(cyclic.valid, false);
  assert.ok(cyclic.errors.some((e) => e.toLowerCase().includes('cycle')));

  const badExpr = validateGraphLocal(
    [
      { id: 's', type: 'dataSource', data: { deviceId: 'd1', metric: 'temp' } },
      { id: 'm', type: 'mathOperation', data: { kind: 'expression', expression: 'badFn(value)' } },
    ],
    [{ id: 'e1', source: 's', target: 'm' }]
  );
  assert.equal(badExpr.valid, false);
  assert.ok(badExpr.errors.some((e) => e.includes('Expression error')));
});

test('compileGraphLocal and evaluateGraphWithTrace produce stages and step debugger snapshots', () => {
  const nodes = [
    { id: 's1', type: 'dataSource', position: { x: 0, y: 0 }, data: { label: 'Sensor', deviceId: 't1', metric: 'temp', unit: 'C' } },
    { id: 'm1', type: 'mathOperation', position: { x: 0, y: 0 }, data: { label: 'Boost', kind: 'expression', expression: 'round(value * 1.1, 1)', mode: 'transform', outputField: 'value' } },
    { id: 'm2', type: 'mathOperation', position: { x: 0, y: 0 }, data: { label: 'Gate', kind: 'threshold', operator: '>', threshold: 90 } },
    { id: 'a1', type: 'actionTrigger', position: { x: 0, y: 0 }, data: { label: 'Alert', kind: 'alert', message: '{deviceId} {metric}={value}' } },
  ];
  const edges = [
    { id: 'e1', source: 's1', target: 'm1' },
    { id: 'e2', source: 'm1', target: 'm2' },
    { id: 'e3', source: 'm2', target: 'a1' },
  ];

  const compiled = compileGraphLocal(nodes, edges);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.stages.length, 4);

  const sim = evaluateGraphWithTrace(nodes, edges, [
    { deviceId: 't1', metric: 'temp', value: 70, unit: 'C' }, // 77 -> filtered
    { deviceId: 't1', metric: 'temp', value: 90, unit: 'C' }, // 99 -> alert
  ]);
  assert.equal(sim.actions.length, 1);
  assert.equal(sim.actions[0].message, 't1 temp=99');
  assert.ok(sim.steps.length >= 7);
  assert.equal(sim.steps.some((s) => s.nodeId === 'm2' && s.status === 'filtered'), true);
  assert.equal(sim.steps.some((s) => s.nodeId === 'a1' && s.status === 'alert'), true);
  assert.equal(sim.nodeMetrics.m1.count, 2);
});

test('interpolateTemplate replaces tokens and leaves unknown tokens intact', () => {
  const msg = interpolateTemplate('Alert {deviceId}: {metric}={value} (> {threshold}) {unknown}', {
    deviceId: 'pump-2',
    metric: 'pressure',
    value: 92.345,
  }, { threshold: 80 });
  assert.equal(msg, 'Alert pump-2: pressure=92.34 (> 80) {unknown}');
});

test('autoLayoutGraph assigns increasing X positions along topological ranks', () => {
  const nodes = [
    { id: 's', type: 'dataSource', position: { x: 400, y: 10 }, data: {} },
    { id: 'm', type: 'mathOperation', position: { x: 10, y: 10 }, data: {} },
    { id: 'a', type: 'actionTrigger', position: { x: 5, y: 10 }, data: {} },
  ];
  const edges = [
    { id: 'e1', source: 's', target: 'm' },
    { id: 'e2', source: 'm', target: 'a' },
  ];
  const laid = autoLayoutGraph(nodes, edges, { direction: 'LR', rankSep: 250 });
  const posById = new Map(laid.map((n) => [n.id, n.position]));
  assert.ok(posById.get('s').x < posById.get('m').x);
  assert.ok(posById.get('m').x < posById.get('a').x);
});

test('undoHistory and redoHistory maintain immutable snapshot stacks', () => {
  let history = createHistoryState(10);
  const s0 = { nodes: [{ id: 'a' }], edges: [] };
  const s1 = { nodes: [{ id: 'a' }, { id: 'b' }], edges: [] };
  history = pushHistory(history, s0);

  const undone = undoHistory(history, s1);
  assert.ok(undone);
  assert.equal(undone.snapshot.nodes.length, 1);

  const redone = redoHistory(undone.history, undone.snapshot);
  assert.ok(redone);
  assert.equal(redone.snapshot.nodes.length, 2);
});

test('duplicateSelection clones nodes with new IDs and rewires internal edges', () => {
  const nodes = [
    { id: 'source-1', type: 'dataSource', position: { x: 10, y: 20 }, data: { label: 'S1' } },
    { id: 'math-1', type: 'mathOperation', position: { x: 200, y: 20 }, data: { label: 'M1' } },
  ];
  const edges = [{ id: 'e1', source: 'source-1', target: 'math-1' }];
  const dup = duplicateSelection(nodes, edges, ['source-1', 'math-1'], { x: 50, y: 60 });
  assert.equal(dup.nodes.length, 2);
  assert.notEqual(dup.nodes[0].id, 'source-1');
  assert.equal(dup.nodes[0].position.x, 60);
  assert.equal(dup.edges.length, 1);
  assert.equal(dup.edges[0].source, dup.nodes[0].id);
  assert.equal(dup.edges[0].target, dup.nodes[1].id);
});

test('parseImportedGraph and local storage graph CRUD work reliably', () => {
  const imported = parseImportedGraph(JSON.stringify({
    name: 'Demo',
    nodes: [{ id: 's1', type: 'dataSource', position: { x: 1, y: 2 }, data: { label: 'S' } }],
    edges: [],
  }));
  assert.equal(imported.name, 'Demo');
  assert.equal(imported.nodes.length, 1);
  assert.throws(() => parseImportedGraph('{"nope": true}'));

  const store = createMemoryStorage();
  const saved = saveLocalGraph({ name: 'Local One', graph: imported }, store);
  assert.equal(loadLocalGraphs(store).length, 1);
  saveLocalGraph({ id: saved._id, name: 'Local Renamed', graph: imported }, store);
  assert.equal(loadLocalGraphs(store)[0].name, 'Local Renamed');
  deleteLocalGraph(saved._id, store);
  assert.equal(loadLocalGraphs(store).length, 0);
});

test('generateSyntheticPoint emits finite values across all waveforms', () => {
  for (const waveform of ['sine', 'spike', 'ramp', 'step']) {
    const pt = generateSyntheticPoint({ waveform, baseline: 75, amplitude: 20 }, 5);
    assert.ok(Number.isFinite(pt.value));
    assert.equal(pt.source, 'demo-stream');
  }
});
