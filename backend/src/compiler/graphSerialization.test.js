import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PassThrough } from 'node:stream';
import express from 'express';
import {
  NODE_LIBRARY,
  createCanvasNode,
  calculateDropPosition,
  serializeGraph,
} from '../../../frontend/src/utils/canvas.js';
import {
  parseReactFlow,
  validateGraph,
  compileGraph,
  simulateGraph,
} from './graphCompiler.js';
import { SavedGraph } from '../models/SavedGraph.js';
import { graphRouter } from '../routes/graphs.js';

function findLibraryDefaults(type, kind) {
  for (const group of NODE_LIBRARY) {
    for (const item of group.items) {
      if (item.type === type && item.defaults?.kind === kind) {
        return { ...item.defaults };
      }
    }
  }
  throw new Error(`Missing NODE_LIBRARY item for ${type}/${kind}`);
}

function attachReactFlowInternals(node) {
  return {
    ...node,
    width: 248,
    height: 164,
    selected: true,
    dragging: false,
    positionAbsolute: { ...node.position },
    measured: { width: 248, height: 164 },
  };
}

function makeReactFlowEdge({
  id,
  sourceNode,
  targetNode,
  sourceHandle = 'out',
  targetHandle = 'in',
  type = 'smoothstep',
  animated = false,
  data = undefined,
}) {
  return {
    id,
    source: sourceNode.id,
    target: targetNode.id,
    sourceHandle,
    targetHandle,
    type,
    animated,
    selected: false,
    sourceNode,
    targetNode,
    ...(data ? { data } : {}),
  };
}

function buildComplexVisualGraph() {
  const mockReactFlow = {
    screenToFlowPosition: ({ x, y }) => ({ x: x * 1.25 - 40.3, y: y * 1.25 - 19.7 }),
    getViewport: () => ({ x: 42.5, y: -18.25, zoom: 0.85 }),
  };

  const nodes = [];
  const addVisualNode = (type, kind, clientX, clientY, overrides = {}) => {
    const pos = calculateDropPosition({ clientX, clientY }, null, mockReactFlow);
    const defaults = { ...findLibraryDefaults(type, kind), ...overrides };
    const created = createCanvasNode(type, defaults, pos, nodes);
    const withInternals = attachReactFlowInternals(created);
    nodes.push(withInternals);
    return withInternals;
  };

  // Layer 1: Multi-source ingress (sensor, simulator, gateway)
  const sTurbineA = addVisualNode('dataSource', 'sensor', 80, 120, {
    label: 'Turbine A Temp',
    deviceId: 'turbine-a',
    metric: 'temperature',
    unit: 'C',
  });
  const sTurbineB = addVisualNode('dataSource', 'simulator', 80, 260, {
    label: 'Turbine B Sim',
    deviceId: 'turbine-b',
    metric: 'temperature',
    unit: 'C',
  });
  const sVibration = addVisualNode('dataSource', 'gateway', 80, 420, {
    label: 'Floor Vibration',
    deviceId: 'gw-floor-1',
    metric: 'vibration',
    unit: 'mm/s',
  });

  // Layer 2: Fan-in scaling (C -> F) & differential delta
  const mScaleF = addVisualNode('mathOperation', 'scale', 300, 190, {
    label: 'Celsius to Fahrenheit',
    factor: 1.8,
    offset: 32,
  });
  const mDeltaVibe = addVisualNode('mathOperation', 'delta', 300, 420, {
    label: 'Vibration Delta',
  });

  // Layer 3: Fan-out from Scale (movingAverage + max accumulator) and Passthrough
  const mMovingAvg = addVisualNode('mathOperation', 'movingAverage', 520, 140, {
    label: 'MA(2) Temp F',
    windowSize: 2,
  });
  const mMaxTemp = addVisualNode('mathOperation', 'max', 520, 260, {
    label: 'Peak Temp F',
  });
  const mPassthrough = addVisualNode('mathOperation', 'passthrough', 520, 420, {
    label: 'Pass Vibration',
  });

  // Layer 4: Threshold gates (>, between, outside)
  const mHighTempGate = addVisualNode('mathOperation', 'threshold', 740, 120, {
    label: 'Critical F > 200',
    operator: '>',
    threshold: 200,
    field: 'value',
  });
  const mBandGate = addVisualNode('mathOperation', 'threshold', 740, 240, {
    label: 'Warm Band [170..210]',
    operator: 'between',
    threshold: 170,
    secondaryThreshold: 210,
    field: 'value',
  });
  const mVibeOutside = addVisualNode('mathOperation', 'threshold', 740, 420, {
    label: 'Vibration Outside [-5..5]',
    operator: 'outside',
    threshold: -5,
    secondaryThreshold: 5,
    field: 'delta',
  });

  // Layer 5: Multiple Action Sinks (sms, webhook, email, log, alert)
  const aSms = addVisualNode('actionTrigger', 'sms', 980, 80, {
    label: 'On-Call SMS',
    target: '+15550199',
    severity: 'critical',
    message: 'CRITICAL {deviceId} {metric}={value} (> {threshold})',
  });
  const aWebhook = addVisualNode('actionTrigger', 'webhook', 980, 170, {
    label: 'PagerDuty Webhook',
    target: 'https://hooks.nexusflow.test/critical',
    url: 'https://hooks.nexusflow.test/critical',
    severity: 'critical',
    message: 'Webhook {deviceId}: {value}',
  });
  const aEmail = addVisualNode('actionTrigger', 'email', 980, 260, {
    label: 'Ops Email',
    target: 'ops@nexusflow.io',
    severity: 'warning',
    message: 'Warm band {deviceId}: {value}',
  });
  const aLog = addVisualNode('actionTrigger', 'log', 980, 350, {
    label: 'Audit Log',
    target: 'server-log',
    severity: 'info',
    message: 'Peak {deviceId}: {value}',
  });
  const aConsole = addVisualNode('actionTrigger', 'alert', 980, 440, {
    label: 'Operator Console',
    target: 'operator-console',
    severity: 'critical',
    message: 'Vibration spike on {deviceId}: delta={delta}',
  });

  const edges = [
    // Fan-in: Turbine A & B -> Scale
    makeReactFlowEdge({ id: 'e-ta-scale', sourceNode: sTurbineA, targetNode: mScaleF, animated: true }),
    makeReactFlowEdge({ id: 'e-tb-scale', sourceNode: sTurbineB, targetNode: mScaleF, animated: true }),
    // Vibration -> Delta -> Passthrough -> Outside gate -> Console Alert
    makeReactFlowEdge({ id: 'e-v-delta', sourceNode: sVibration, targetNode: mDeltaVibe }),
    makeReactFlowEdge({ id: 'e-delta-pass', sourceNode: mDeltaVibe, targetNode: mPassthrough }),
    makeReactFlowEdge({ id: 'e-pass-outside', sourceNode: mPassthrough, targetNode: mVibeOutside }),
    makeReactFlowEdge({ id: 'e-outside-console', sourceNode: mVibeOutside, targetNode: aConsole, data: { route: 'vibration' } }),
    // Fan-out from Scale -> MovingAverage & Max
    makeReactFlowEdge({ id: 'e-scale-ma', sourceNode: mScaleF, targetNode: mMovingAvg, sourceHandle: 'out-a' }),
    makeReactFlowEdge({ id: 'e-scale-max', sourceNode: mScaleF, targetNode: mMaxTemp, sourceHandle: 'out-b' }),
    // MovingAverage -> HighTemp & Band gates
    makeReactFlowEdge({ id: 'e-ma-high', sourceNode: mMovingAvg, targetNode: mHighTempGate }),
    makeReactFlowEdge({ id: 'e-ma-band', sourceNode: mMovingAvg, targetNode: mBandGate }),
    // Max -> Audit Log
    makeReactFlowEdge({ id: 'e-max-log', sourceNode: mMaxTemp, targetNode: aLog }),
    // HighTemp -> SMS & Webhook fan-out
    makeReactFlowEdge({ id: 'e-high-sms', sourceNode: mHighTempGate, targetNode: aSms }),
    makeReactFlowEdge({ id: 'e-high-hook', sourceNode: mHighTempGate, targetNode: aWebhook }),
    // Band -> Ops Email
    makeReactFlowEdge({ id: 'e-band-email', sourceNode: mBandGate, targetNode: aEmail }),
  ];

  return {
    nodes,
    edges,
    viewport: mockReactFlow.getViewport(),
  };
}

const app = express();
app.use(express.json({ limit: '2mb' }));
app.use('/api/graphs', graphRouter);

function dispatchJsonRequest(method, url, body) {
  return new Promise((resolve, reject) => {
    const rawBody = JSON.stringify(body);
    const reqSocket = new PassThrough();
    const req = new http.IncomingMessage(reqSocket);
    req.method = method;
    req.url = url;
    req.headers = {
      'content-type': 'application/json',
      'content-length': String(Buffer.byteLength(rawBody)),
    };

    const res = new http.ServerResponse(req);
    const chunks = [];
    let settled = false;

    res.write = (chunk, encoding, cb) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
      }
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();
      return true;
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
      }
      if (typeof encoding === 'function') encoding();
      else if (typeof cb === 'function') cb();

      if (settled) return res;
      settled = true;

      const jsonText = Buffer.concat(chunks).toString('utf8');
      try {
        resolve({ status: res.statusCode, json: JSON.parse(jsonText) });
      } catch (err) {
        reject(new Error(`Invalid JSON response (${res.statusCode}): ${err.message}\n${jsonText}`));
      }
      return res;
    };

    app(req, res, (err) => {
      if (!settled && err) {
        settled = true;
        reject(err);
      }
    });

    req.push(rawBody);
    req.push(null);
  });
}

test('complex visual graph serializes into valid JSON accepted by compiler and SavedGraph schema', () => {
  const { nodes, edges, viewport } = buildComplexVisualGraph();

  // Frontend serialization
  const serialized = serializeGraph(nodes, edges, {
    name: 'Plant Multi-Branch Monitor',
    viewport,
  });

  // Verify strict JSON validity
  const jsonPayload = JSON.stringify(serialized);
  assert.equal(typeof jsonPayload, 'string');
  const parsedJson = JSON.parse(jsonPayload);
  assert.deepEqual(parsedJson, serialized);

  assert.equal(parsedJson.version, 2);
  assert.equal(parsedJson.name, 'Plant Multi-Branch Monitor');
  assert.equal(parsedJson.nodes.length, 16);
  assert.equal(parsedJson.edges.length, 14);
  assert.deepEqual(parsedJson.viewport, viewport);

  // Confirm React Flow runtime properties were stripped
  for (const node of parsedJson.nodes) {
    assert.equal(node.width, undefined);
    assert.equal(node.height, undefined);
    assert.equal(node.positionAbsolute, undefined);
    assert.equal(node.dragging, undefined);
    assert.equal(node.selected, undefined);
    assert.equal(Number.isInteger(node.position.x), true);
    assert.equal(Number.isInteger(node.position.y), true);
  }
  for (const edge of parsedJson.edges) {
    assert.equal(edge.sourceNode, undefined);
    assert.equal(edge.targetNode, undefined);
    assert.equal(edge.selected, undefined);
  }

  // Mongoose SavedGraph schema compatibility check (without needing live DB)
  const savedDoc = new SavedGraph({
    owner: '6738df92a54361e05a10982c',
    name: parsedJson.name,
    graph: parsedJson,
  });
  assert.equal(savedDoc.validateSync(), undefined);

  // Backend parseReactFlow + validateGraph + compileGraph directly from JSON string
  const parsedByBackend = parseReactFlow(jsonPayload);
  assert.equal(parsedByBackend.nodes.length, 16);
  assert.equal(parsedByBackend.edges.length, 14);
  assert.deepEqual(parsedByBackend.viewport, viewport);

  const validation = validateGraph(jsonPayload);
  assert.equal(validation.ok, true);
  assert.deepEqual(validation.errors, []);
  assert.equal(validation.summary.nodeCount, 16);
  assert.equal(validation.summary.edgeCount, 14);
  assert.equal(validation.summary.sourceNodes.length, 3);
  assert.equal(validation.summary.mathNodes.length, 8);
  assert.equal(validation.summary.actionNodes.length, 5);
  assert.equal(validation.summary.topoOrder.length, 16);

  const compiled = compileGraph(jsonPayload);
  assert.equal(compiled.ok, true);
  assert.equal(compiled.compiled.executable, true);
  assert.equal(compiled.compiled.pipelines.length, 3);

  // End-to-end simulation of the serialized JSON graph
  const sim = simulateGraph(jsonPayload, [
    // 80C -> 176F (inside warm band [170..210], MA=176F)
    { deviceId: 'turbine-a', metric: 'temperature', value: 80, unit: 'C' },
    // 105C -> 221F; MA(176, 221) = 198.5F (inside warm band [170..210], not > 200)
    { deviceId: 'turbine-b', metric: 'temperature', value: 105, unit: 'C' },
    // 110C -> 230F; MA(221, 230) = 225.5F (> 200 critical -> triggers SMS + Webhook!)
    { deviceId: 'turbine-a', metric: 'temperature', value: 110, unit: 'C' },
    // Vibration delta: 2 -> 12 (delta = +10, outside [-5..5] -> triggers Console Alert!)
    { deviceId: 'gw-floor-1', metric: 'vibration', value: 2, unit: 'mm/s' },
    { deviceId: 'gw-floor-1', metric: 'vibration', value: 12, unit: 'mm/s' },
  ]);

  assert.equal(sim.ok, true);
  const byKind = sim.actions.reduce((acc, a) => {
    acc[a.kind] = (acc[a.kind] || 0) + 1;
    return acc;
  }, {});

  // Audit log fires on all 3 temperature points (from Max accumulator)
  assert.equal(byKind.log, 3);
  // Email fires on first two MA points in [170..210] (176F and 198.5F)
  assert.equal(byKind.email, 2);
  // SMS and Webhook each fire once when MA = 225.5F > 200
  assert.equal(byKind.sms, 1);
  assert.equal(byKind.webhook, 1);
  // Console alert fires once when vibration delta = 10 outside [-5..5]
  assert.equal(byKind.alert, 1);

  const smsAction = sim.actions.find((a) => a.kind === 'sms');
  assert.match(smsAction.message, /CRITICAL turbine-a temperature=225\.50 \(> 200\)/);
});

test('frontend serialized JSON succeeds over Express /validate, /compile, and /simulate endpoints', async () => {
  const { nodes, edges, viewport } = buildComplexVisualGraph();
  const serialized = serializeGraph(nodes, edges, {
    name: 'HTTP Roundtrip Complex Pipeline',
    viewport,
  });

  // 1. Validate through Express JSON middleware + graphRouter
  const { status: valStatus, json: valJson } = await dispatchJsonRequest('POST', '/api/graphs/validate', {
    graph: serialized,
  });
  assert.equal(valStatus, 200);
  assert.equal(valJson.ok, true);
  assert.equal(valJson.summary.nodeCount, 16);
  assert.equal(valJson.summary.edgeCount, 14);

  // 2. Compile through Express JSON middleware + graphRouter
  const { status: compStatus, json: compJson } = await dispatchJsonRequest('POST', '/api/graphs/compile', {
    graph: serialized,
  });
  assert.equal(compStatus, 200);
  assert.equal(compJson.ok, true);
  assert.equal(compJson.compiled.executable, true);
  assert.equal(compJson.compiled.engine, 'rxjs');
  assert.equal(compJson.compiled.edgeCount, 14);

  // 3. Simulate through Express JSON middleware + graphRouter
  const { status: simStatus, json: simJson } = await dispatchJsonRequest('POST', '/api/graphs/simulate', {
    graph: serialized,
    events: [
      { deviceId: 'turbine-a', metric: 'temperature', value: 120, unit: 'C' },
    ],
  });
  assert.equal(simStatus, 200);
  assert.equal(simJson.ok, true);
  // 120C -> 248F (> 200): triggers SMS + Webhook + Log (3 actions)
  assert.equal(simJson.actions.length, 3);
  assert.deepEqual(
    simJson.actions.map((a) => a.kind).sort(),
    ['log', 'sms', 'webhook']
  );
});

test('large 52-node multi-layer visual DAG serializes accurately to valid JSON for backend compilation', async () => {
  const nodes = [];
  const edges = [];

  // 4 Sources
  const sources = [];
  for (let i = 0; i < 4; i += 1) {
    const node = attachReactFlowInternals(
      createCanvasNode(
        'dataSource',
        { label: `Sensor ${i}`, kind: 'sensor', deviceId: `dev-${i}`, metric: 'pressure', unit: 'psi' },
        { x: 50.25, y: i * 160 + 40.75 },
        nodes
      )
    );
    nodes.push(node);
    sources.push(node);
  }

  // 40 Math nodes across 4 layers (10 per layer) with cross-layer fan-out and fan-in
  const layers = [];
  for (let layerIdx = 0; layerIdx < 4; layerIdx += 1) {
    const layer = [];
    for (let i = 0; i < 10; i += 1) {
      const kind = layerIdx === 0 ? 'scale' : layerIdx === 1 ? 'movingAverage' : layerIdx === 2 ? 'passthrough' : 'threshold';
      const data =
        kind === 'scale'
          ? { label: `Scale L${layerIdx}-${i}`, kind, factor: 1.5, offset: 10 }
          : kind === 'movingAverage'
            ? { label: `MA L${layerIdx}-${i}`, kind, windowSize: 2 }
            : kind === 'threshold'
              ? { label: `TH L${layerIdx}-${i}`, kind, operator: '>', threshold: 50, field: 'value' }
              : { label: `Pass L${layerIdx}-${i}`, kind };
      const node = attachReactFlowInternals(
        createCanvasNode(
          'mathOperation',
          data,
          { x: 250 + layerIdx * 220 + 0.4, y: i * 95 + 0.6 },
          nodes
        )
      );
      nodes.push(node);
      layer.push(node);

      if (layerIdx === 0) {
        const src = sources[i % sources.length];
        edges.push(makeReactFlowEdge({ id: `e-s-${src.id}-${node.id}`, sourceNode: src, targetNode: node }));
      } else {
        const prevLayer = layers[layerIdx - 1];
        const parentA = prevLayer[i];
        const parentB = prevLayer[(i + 1) % prevLayer.length];
        edges.push(makeReactFlowEdge({ id: `e-l${layerIdx}-a-${i}`, sourceNode: parentA, targetNode: node }));
        if (i % 2 === 0) {
          edges.push(makeReactFlowEdge({ id: `e-l${layerIdx}-b-${i}`, sourceNode: parentB, targetNode: node }));
        }
      }
    }
    layers.push(layer);
  }

  // 8 Action nodes connected to final math layer
  const finalMathLayer = layers[layers.length - 1];
  for (let i = 0; i < 8; i += 1) {
    const action = attachReactFlowInternals(
      createCanvasNode(
        'actionTrigger',
        { label: `Action ${i}`, kind: 'alert', channel: 'alert', target: 'ops', message: 'Alert {deviceId}={value}' },
        { x: 1200, y: i * 110 },
        nodes
      )
    );
    nodes.push(action);
    edges.push(
      makeReactFlowEdge({
        id: `e-act-${i}`,
        sourceNode: finalMathLayer[i],
        targetNode: action,
      })
    );
  }

  assert.equal(nodes.length, 52);
  assert.ok(edges.length > 60);

  const serialized = serializeGraph(nodes, edges, { name: '52-Node Stress Graph' });
  const jsonText = JSON.stringify(serialized);
  const roundTripped = JSON.parse(jsonText);

  assert.equal(roundTripped.nodes.length, 52);
  assert.equal(roundTripped.edges.length, edges.length);

  // Send through Express JSON middleware to /api/graphs/compile and /api/graphs/simulate
  const { status: compStatus, json: compJson } = await dispatchJsonRequest('POST', '/api/graphs/compile', {
    graph: roundTripped,
  });
  assert.equal(compStatus, 200);
  assert.equal(compJson.ok, true);
  assert.equal(compJson.summary.nodeCount, 52);
  assert.equal(compJson.summary.edgeCount, edges.length);
  assert.equal(compJson.summary.topoOrder.length, 52);

  const { status: simStatus, json: simJson } = await dispatchJsonRequest('POST', '/api/graphs/simulate', {
    graph: roundTripped,
    events: [{ deviceId: 'dev-0', metric: 'pressure', value: 100, unit: 'psi' }],
  });
  assert.equal(simStatus, 200);
  assert.equal(simJson.ok, true);
  assert.ok(simJson.actions.length > 0);
});
