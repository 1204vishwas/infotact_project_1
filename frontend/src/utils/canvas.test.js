import test from 'node:test';
import assert from 'node:assert/strict';
import {
  generateNodeId,
  createCanvasNode,
  serializeGraph,
  calculateDropPosition,
  NODE_LIBRARY,
} from './canvas.js';

test('NODE_LIBRARY includes required categories and items', () => {
  const categories = NODE_LIBRARY.map((c) => c.category);
  assert.ok(categories.includes('Data Sources'));
  assert.ok(categories.includes('Math Operations'));
  assert.ok(categories.includes('Action Triggers'));

  const allItems = NODE_LIBRARY.flatMap((c) => c.items);
  assert.ok(allItems.some((i) => i.type === 'dataSource'));
  assert.ok(allItems.some((i) => i.type === 'mathOperation'));
  assert.ok(allItems.some((i) => i.type === 'actionTrigger'));
});

test('generateNodeId produces unique prefixed IDs without collisions', () => {
  const existing = [{ id: 'source-11' }, { id: 'source-12' }];
  const id1 = generateNodeId('dataSource', existing);
  assert.ok(id1.startsWith('source-'));
  assert.ok(!existing.some((n) => n.id === id1));

  const mathId = generateNodeId('mathOperation', []);
  assert.ok(mathId.startsWith('math-'));

  const actionId = generateNodeId('actionTrigger', []);
  assert.ok(actionId.startsWith('action-'));
});

test('createCanvasNode constructs valid React Flow node data structure', () => {
  const position = { x: 320, y: 240 };
  const defaults = { label: 'Temp Sensor', deviceId: 't-100', metric: 'temperature' };
  const node = createCanvasNode('dataSource', defaults, position, []);

  assert.equal(node.type, 'dataSource');
  assert.deepEqual(node.position, position);
  assert.equal(node.data.label, 'Temp Sensor');
  assert.equal(node.data.deviceId, 't-100');
  assert.ok(node.id.startsWith('source-'));
});

test('serializeGraph creates compliant version 2 export schema', () => {
  const nodes = [
    { id: 'source-1', type: 'dataSource', position: { x: 100.4, y: 150.8 }, data: { label: 'Src' } },
    { id: 'action-1', type: 'actionTrigger', position: { x: 400, y: 150 }, data: { label: 'Act' } },
  ];
  const edges = [
    { id: 'e1', source: 'source-1', target: 'action-1' },
  ];

  const serialized = serializeGraph(nodes, edges, { name: 'Test Pipeline' });

  assert.equal(serialized.version, 2);
  assert.equal(serialized.name, 'Test Pipeline');
  assert.equal(serialized.nodes.length, 2);
  assert.equal(serialized.edges.length, 1);
  assert.equal(serialized.nodes[0].position.x, 100);
  assert.equal(serialized.nodes[0].position.y, 151);
  assert.equal(serialized.edges[0].type, 'smoothstep');
});

test('serializeGraph strips React Flow internals and sanitizes complex node/edge payloads into valid JSON', () => {
  const sourceNode = {
    id: 'source-1',
    type: 'dataSource',
    position: { x: -12.6, y: -0.2 },
    positionAbsolute: { x: -12.6, y: -0.2 },
    width: 240,
    height: 160,
    selected: true,
    dragging: false,
    data: {
      label: 'Turbine Sensor',
      deviceId: 'turbine-01',
      metric: 'temperature',
      nested: { tags: ['critical', undefined, 42], limits: { min: 10, bad: Number.NaN } },
      ignoredFn: () => 'nope',
      createdAt: new Date('2026-12-06T00:00:00.000Z'),
    },
  };
  sourceNode.data.selfRef = sourceNode;

  const actionNode = {
    id: 'action-1',
    type: 'actionTrigger',
    position: { x: Number.NaN, y: Number.POSITIVE_INFINITY },
    data: { label: 'Alert', kind: 'alert', count: 5n },
  };

  const nodes = [sourceNode, actionNode];
  const edges = [
    {
      source: 'source-1',
      target: 'action-1',
      sourceHandle: 'out-1',
      targetHandle: 'in-1',
      animated: true,
      selected: true,
      sourceNode,
      targetNode: actionNode,
      data: { priority: 'high', threshold: 90 },
    },
  ];

  const serialized = serializeGraph(nodes, edges, {
    name: 'Complex Sanitized Graph',
    viewport: { x: 15.5, y: -20, zoom: 1.25 },
    version: 999,
    nodes: ['should-not-override'],
  });

  // Must remain strictly JSON-roundtrippable without throwing on circular refs or BigInt
  const jsonText = JSON.stringify(serialized);
  const parsed = JSON.parse(jsonText);

  assert.deepEqual(parsed, serialized);
  assert.equal(parsed.version, 2);
  assert.equal(parsed.name, 'Complex Sanitized Graph');
  assert.deepEqual(parsed.viewport, { x: 15.5, y: -20, zoom: 1.25 });

  // Node checks: internals stripped, coords finite/rounded, no -0, circular/fn dropped
  assert.equal(parsed.nodes.length, 2);
  assert.deepEqual(Object.keys(parsed.nodes[0]).sort(), ['data', 'id', 'position', 'type']);
  assert.deepEqual(parsed.nodes[0].position, { x: -13, y: 0 });
  assert.equal(Object.is(parsed.nodes[0].position.y, -0), false);
  assert.equal(parsed.nodes[0].data.ignoredFn, undefined);
  assert.equal(parsed.nodes[0].data.selfRef, undefined);
  assert.equal(parsed.nodes[0].data.createdAt, '2026-12-06T00:00:00.000Z');
  assert.deepEqual(parsed.nodes[0].data.nested, {
    tags: ['critical', null, 42],
    limits: { min: 10, bad: null },
  });

  // Immutability: mutating original node data does not affect serialized output
  sourceNode.data.nested.tags.push('mutated');
  assert.equal(serialized.nodes[0].data.nested.tags.length, 3);

  assert.deepEqual(parsed.nodes[1].position, { x: 0, y: 0 });
  assert.equal(parsed.nodes[1].data.count, '5');

  // Edge checks: deterministic id fallback, handles/animated/data kept, sourceNode/targetNode stripped
  assert.equal(parsed.edges[0].id, 'e-source-1-action-1-0');
  assert.equal(parsed.edges[0].sourceHandle, 'out-1');
  assert.equal(parsed.edges[0].targetHandle, 'in-1');
  assert.equal(parsed.edges[0].animated, true);
  assert.deepEqual(parsed.edges[0].data, { priority: 'high', threshold: 90 });
  assert.equal(parsed.edges[0].sourceNode, undefined);
  assert.equal(parsed.edges[0].targetNode, undefined);
});

test('calculateDropPosition delegates to screenToFlowPosition or project', () => {
  // Scenario 1: screenToFlowPosition available
  const mockFlow1 = {
    screenToFlowPosition: ({ x, y }) => ({ x: x - 50, y: y - 50 }),
  };
  const pos1 = calculateDropPosition({ clientX: 200, clientY: 300 }, null, mockFlow1);
  assert.deepEqual(pos1, { x: 150, y: 250 });

  // Scenario 2: fallback to project with bounds
  const mockFlow2 = {
    project: ({ x, y }) => ({ x: x * 2, y: y * 2 }),
  };
  const bounds = { left: 100, top: 50 };
  const pos2 = calculateDropPosition({ clientX: 250, clientY: 150 }, bounds, mockFlow2);
  assert.deepEqual(pos2, { x: 300, y: 200 });
});
