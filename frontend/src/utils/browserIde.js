/**
 * Complete browser-side Visual Programming IDE Engine for NexusFlow.
 * Runs 100% client-side with zero backend dependency:
 *   - Kahn's topological validation & cycle detection
 *   - Local compilation plan & execution stage analysis
 *   - Step-by-step DAG execution with Input/Output debugger snapshots
 *   - Safe zero-eval Expression DSL evaluation
 *   - Layered topological auto-layout (LR / TB)
 *   - Immutable Undo/Redo history stack
 *   - Multi-node duplicate / copy-paste with internal edge rewiring
 *   - LocalStorage graph persistence & JSON import validation
 *   - Synthetic waveform generator for the in-browser live simulator
 */

import { evaluateExpressionDsl, validateExpressionDsl } from './expressionDsl.js';
import { computeNodeDepths, matchesLocalSource } from './canvasFlow.js';
import { generateNodeId } from './canvas.js';

const SOURCE_TYPES = new Set(['dataSource', 'source', 'sensor', 'simulator', 'gateway']);
const MATH_TYPES = new Set(['mathOperation', 'filter', 'math', 'operation', 'transform']);
const ACTION_TYPES = new Set(['actionTrigger', 'action', 'trigger', 'sink', 'alert']);
export const LOCAL_GRAPHS_KEY = 'nexusflow.local_graphs_v1';

function toNum(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function compareOp(operator, left, right, secondary = null) {
  const op = String(operator || '>').trim();
  switch (op) {
    case '>': return left > right;
    case '>=': return left >= right;
    case '<': return left < right;
    case '<=': return left <= right;
    case '==':
    case '===': return left === right;
    case '!=':
    case '!==': return left !== right;
    case 'between': {
      const min = Math.min(right, secondary ?? right);
      const max = Math.max(right, secondary ?? right);
      return left >= min && left <= max;
    }
    case 'outside': {
      const min = Math.min(right, secondary ?? right);
      const max = Math.max(right, secondary ?? right);
      return left < min || left > max;
    }
    default:
      return left > right;
  }
}

export function interpolateTemplate(template, event = {}, nodeData = {}) {
  const raw = String(template || 'Rule triggered for {deviceId}: {metric}={value}');
  const ctx = {
    ...event,
    threshold: nodeData.threshold ?? event.threshold ?? '',
    label: nodeData.label ?? '',
  };
  return raw.replace(/\{([A-Za-z0-9_.-]+)\}/g, (_match, key) => {
    const val = key.split('.').reduce((acc, part) => (acc != null && typeof acc === 'object' ? acc[part] : undefined), ctx);
    if (val === undefined || val === null) return `{${key}}`;
    if (typeof val === 'number') {
      return Number.isInteger(val) ? String(val) : val.toFixed(2).replace(/\.00$/, '');
    }
    return String(val);
  });
}

/**
 * Validates a React Flow graph locally using Kahn's algorithm for cycle detection
 * plus structural & expression DSL diagnostics.
 */
export function validateGraphLocal(nodes = [], edges = []) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const errors = [];
  const warnings = [];

  if (safeNodes.length === 0) {
    return {
      ok: false,
      valid: false,
      errors: ['Graph is empty. Add at least one Data Source and one Action Trigger.'],
      warnings: [],
      stats: { nodeCount: 0, edgeCount: 0, sources: 0, transforms: 0, actions: 0 },
      order: [],
    };
  }

  const nodeIds = new Set();
  const duplicateIds = new Set();
  const nodesById = new Map();

  for (const node of safeNodes) {
    const id = String(node?.id || '');
    if (!id) {
      errors.push('Found a node without an ID.');
      continue;
    }
    if (nodeIds.has(id)) duplicateIds.add(id);
    nodeIds.add(id);
    nodesById.set(id, node);
  }
  for (const dup of duplicateIds) {
    errors.push(`Duplicate node ID detected: "${dup}".`);
  }

  const sources = safeNodes.filter((n) => SOURCE_TYPES.has(n.type));
  const transforms = safeNodes.filter((n) => MATH_TYPES.has(n.type));
  const actions = safeNodes.filter((n) => ACTION_TYPES.has(n.type));

  if (sources.length === 0) {
    warnings.push('No Data Source node found. Add a Sensor, Simulator, or Gateway to emit events.');
  }
  if (actions.length === 0) {
    warnings.push('No Action Trigger node found. Events will be transformed but never fire an alert.');
  }

  // Validate edges & build adjacency for Kahn's algorithm
  const inDegree = new Map(safeNodes.map((n) => [n.id, 0]));
  const outgoing = new Map(safeNodes.map((n) => [n.id, []]));
  const connected = new Set();

  for (const edge of safeEdges) {
    if (!nodesById.has(edge.source)) {
      errors.push(`Edge "${edge.id}" references missing source node "${edge.source}".`);
      continue;
    }
    if (!nodesById.has(edge.target)) {
      errors.push(`Edge "${edge.id}" references missing target node "${edge.target}".`);
      continue;
    }
    if (edge.source === edge.target) {
      errors.push(`Self-loop detected on node "${edge.source}".`);
      continue;
    }
    outgoing.get(edge.source).push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
    connected.add(edge.source);
    connected.add(edge.target);
  }

  // Kahn's topological sort
  const queue = [];
  for (const [id, deg] of inDegree.entries()) {
    if (deg === 0) queue.push(id);
  }
  const order = [];
  while (queue.length > 0) {
    const id = queue.shift();
    order.push(id);
    for (const next of outgoing.get(id) || []) {
      const nextDeg = (inDegree.get(next) || 0) - 1;
      inDegree.set(next, nextDeg);
      if (nextDeg === 0) queue.push(next);
    }
  }
  if (order.length < nodesById.size) {
    const cycleNodes = [...nodesById.keys()].filter((id) => !order.includes(id));
    errors.push(`Cycle detected involving node(s): ${cycleNodes.join(', ')}.`);
  }

  // Isolated / dead-end / DSL checks
  for (const node of safeNodes) {
    if (safeNodes.length > 1 && !connected.has(node.id)) {
      warnings.push(`Node "${node.data?.label || node.id}" is disconnected.`);
    }
    if (SOURCE_TYPES.has(node.type) && (outgoing.get(node.id) || []).length === 0) {
      warnings.push(`Data Source "${node.data?.label || node.id}" has no outgoing connections.`);
    }
    if (MATH_TYPES.has(node.type) && node.data?.kind === 'expression') {
      const check = validateExpressionDsl(node.data.expression || '');
      if (!check.ok) {
        errors.push(`Expression error in "${node.data?.label || node.id}": ${check.error}`);
      }
    }
    if (MATH_TYPES.has(node.type) && node.data?.kind === 'script') {
      warnings.push(
        `Script node "${node.data?.label || node.id}" uses isolated VM execution on the backend; in browser-only mode it acts as a safe passthrough.`
      );
    }
  }

  const valid = errors.length === 0;
  return {
    ok: valid,
    valid,
    errors,
    warnings,
    order,
    stats: {
      nodeCount: safeNodes.length,
      edgeCount: safeEdges.length,
      sources: sources.length,
      transforms: transforms.length,
      actions: actions.length,
    },
  };
}

/**
 * Produces a browser-side compilation plan showing execution stages,
 * topological ordering, and DSL variable dependencies.
 */
export function compileGraphLocal(nodes = [], edges = []) {
  const validation = validateGraphLocal(nodes, edges);
  const depths = computeNodeDepths(nodes, edges);
  const stageMap = new Map();

  for (const node of nodes) {
    const depth = depths.get(node.id) ?? 0;
    if (!stageMap.has(depth)) stageMap.set(depth, []);
    const info = {
      id: node.id,
      type: node.type,
      kind: node.data?.kind || node.type,
      label: node.data?.label || node.id,
      engine:
        node.data?.kind === 'expression'
          ? 'Browser-AST'
          : node.data?.kind === 'script'
            ? 'Passthrough (VM on server)'
            : ACTION_TYPES.has(node.type)
              ? 'Action-Sink'
              : 'DAG-Native',
    };
    if (node.data?.kind === 'expression') {
      const check = validateExpressionDsl(node.data.expression || '');
      if (check.ok) info.variables = check.variables;
    }
    stageMap.get(depth).push(info);
  }

  const stages = [...stageMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([stage, stageNodes]) => ({ stage, nodes: stageNodes }));

  return {
    ok: validation.valid,
    engine: 'NexusFlow Browser Compiler v1 (zero-backend)',
    compiledAt: new Date().toISOString(),
    validation,
    executionOrder: validation.order,
    stages,
    summary: validation.valid
      ? `Compiled ${nodes.length} node(s) and ${edges.length} wire(s) into ${stages.length} execution stage(s).`
      : `Compilation failed with ${validation.errors.length} error(s).`,
  };
}

/**
 * Evaluates a batch of events across the DAG completely in the browser and
 * produces full step-by-step debugger snapshots + trace waves + node metrics.
 */
export function evaluateGraphWithTrace(nodes = [], edges = [], events = [], persistentState = null) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const list = Array.isArray(events) ? events : [events];

  const nodesById = new Map(safeNodes.map((n) => [n.id, n]));
  const outgoingEdges = new Map(safeNodes.map((n) => [n.id, []]));
  for (const edge of safeEdges) {
    if (nodesById.has(edge.source) && nodesById.has(edge.target)) {
      outgoingEdges.get(edge.source).push(edge);
    }
  }

  const nodeState = persistentState || new Map();
  const trace = [];
  const edgeTraces = [];
  const actions = [];
  const steps = [];
  const nodeMetrics = {};

  const recordMetric = (nodeId, status, durationMs) => {
    if (!nodeMetrics[nodeId]) {
      nodeMetrics[nodeId] = { count: 0, passed: 0, filtered: 0, alerts: 0, errors: 0, totalMs: 0 };
    }
    const m = nodeMetrics[nodeId];
    m.count += 1;
    m.totalMs += durationMs;
    if (status === 'filtered') m.filtered += 1;
    else if (status === 'alert') m.alerts += 1;
    else if (status === 'error') m.errors += 1;
    else m.passed += 1;
  };

  const evaluateNode = (node, evt) => {
    if (!node) return { out: null, status: 'filtered', engine: 'none', note: 'Missing node' };

    if (SOURCE_TYPES.has(node.type)) {
      if (!matchesLocalSource(node, evt)) {
        return {
          out: null,
          status: 'filtered',
          engine: 'source-match',
          note: `Skipped (expected ${node.data?.deviceId || '*'}/${node.data?.metric || '*'})`,
        };
      }
      return {
        out: {
          timestamp: evt.timestamp || new Date().toISOString(),
          deviceId: evt.deviceId ?? node.data?.deviceId ?? null,
          metric: evt.metric ?? node.data?.metric ?? null,
          unit: evt.unit ?? node.data?.unit ?? null,
          value: toNum(evt.value),
        },
        status: 'passed',
        engine: 'source',
        note: 'Emitted telemetry event',
      };
    }

    if (MATH_TYPES.has(node.type)) {
      const kind = String(node.data?.kind || 'threshold').trim();
      const val = toNum(evt.value);
      const state = nodeState.get(node.id) || { values: [], hasPrev: false, prev: 0, prevTime: 0, extremum: val };

      if (kind === 'movingAverage') {
        const windowSize = Math.max(1, Math.floor(toNum(node.data?.windowSize, 5)));
        state.values = state.values.concat(val).slice(-windowSize);
        const avg = state.values.reduce((a, b) => a + b, 0) / state.values.length;
        nodeState.set(node.id, state);
        return {
          out: { ...evt, value: Number(avg.toFixed(4)) },
          status: 'passed',
          engine: 'window',
          note: `SMA(${state.values.length}/${windowSize}) = ${avg.toFixed(2)}`,
        };
      }

      if (kind === 'threshold' || kind === 'comparison' || node.type === 'filter') {
        const field = String(node.data?.field || 'value');
        const operator = String(node.data?.operator || '>');
        const threshold = toNum(node.data?.threshold, 80);
        const secondary = node.data?.secondaryThreshold != null ? toNum(node.data.secondaryThreshold, threshold) : null;
        const candidate = toNum(evt[field], val);
        const passed = compareOp(operator, candidate, threshold, secondary);
        return {
          out: passed ? { ...evt } : null,
          status: passed ? 'passed' : 'filtered',
          engine: 'condition',
          note: `${field} (${candidate}) ${operator} ${threshold} → ${passed ? 'PASS' : 'DROP'}`,
        };
      }

      if (kind === 'scale') {
        const factor = toNum(node.data?.factor, 1);
        const offset = toNum(node.data?.offset, 0);
        const outVal = Number((val * factor + offset).toFixed(4));
        return {
          out: { ...evt, value: outVal },
          status: 'passed',
          engine: 'math',
          note: `(${val} × ${factor}) + ${offset} = ${outVal}`,
        };
      }

      if (kind === 'delta') {
        const delta = state.hasPrev ? Number((val - state.prev).toFixed(4)) : 0;
        state.hasPrev = true;
        state.prev = val;
        nodeState.set(node.id, state);
        return {
          out: { ...evt, value: val, delta },
          status: 'passed',
          engine: 'differential',
          note: `Δ = ${delta}`,
        };
      }

      if (kind === 'rateOfChange') {
        const time = evt.timestamp ? new Date(evt.timestamp).getTime() : Date.now();
        let rate = 0;
        if (state.hasPrev) {
          const dt = (time - state.prevTime) / 1000;
          rate = dt > 0 ? Number(((val - state.prev) / dt).toFixed(4)) : 0;
        }
        state.hasPrev = true;
        state.prev = val;
        state.prevTime = time;
        nodeState.set(node.id, state);
        return {
          out: { ...evt, rateOfChange: rate },
          status: 'passed',
          engine: 'derivative',
          note: `dv/dt = ${rate}/s`,
        };
      }

      if (kind === 'min' || kind === 'max') {
        const extremum = state.hasPrev
          ? (kind === 'min' ? Math.min(state.extremum, val) : Math.max(state.extremum, val))
          : val;
        state.hasPrev = true;
        state.extremum = extremum;
        nodeState.set(node.id, state);
        return {
          out: { ...evt, [kind]: extremum },
          status: 'passed',
          engine: 'accumulator',
          note: `${kind.toUpperCase()} = ${extremum}`,
        };
      }

      if (kind === 'expression') {
        const expr = String(node.data?.expression || 'value');
        const mode = node.data?.mode === 'filter' ? 'filter' : 'transform';
        const outputField = String(node.data?.outputField || 'value').trim() || 'value';
        try {
          const result = evaluateExpressionDsl(expr, evt);
          if (mode === 'filter') {
            const passed = Boolean(result);
            return {
              out: passed ? { ...evt } : null,
              status: passed ? 'passed' : 'filtered',
              engine: 'dsl-ast',
              note: `filter "${expr}" → ${passed}`,
            };
          }
          const clean = typeof result === 'number' && Number.isFinite(result)
            ? Number(result.toFixed(4))
            : result;
          return {
            out: { ...evt, [outputField]: clean },
            status: 'passed',
            engine: 'dsl-ast',
            note: `${outputField} = ${String(clean)}`,
          };
        } catch (err) {
          return {
            out: null,
            status: 'error',
            engine: 'dsl-ast',
            note: `Expression error: ${err.message}`,
            error: err.message,
          };
        }
      }

      if (kind === 'script') {
        return {
          out: { ...evt },
          status: 'passed',
          engine: 'browser-safe',
          note: 'Script node passed through in browser mode (connect backend for VM sandbox)',
        };
      }

      return { out: { ...evt }, status: 'passed', engine: 'passthrough', note: 'Passed unchanged' };
    }

    if (ACTION_TYPES.has(node.type)) {
      const renderedMessage = interpolateTemplate(node.data?.message, evt, node.data);
      const action = {
        id: `local-alert-${Date.now()}-${actions.length}`,
        nodeId: node.id,
        label: node.data?.label || node.id,
        kind: node.data?.kind || node.data?.channel || 'alert',
        target: node.data?.target || node.data?.url || node.data?.phone || node.data?.email || 'browser-console',
        severity: node.data?.severity || 'critical',
        message: renderedMessage,
        triggeredAt: new Date().toISOString(),
        payload: evt,
        local: true,
      };
      actions.push(action);
      return {
        out: evt,
        status: 'alert',
        engine: 'action-sink',
        note: `[${action.kind.toUpperCase()}] ${renderedMessage}`,
      };
    }

    return { out: evt, status: 'passed', engine: 'generic', note: 'Forwarded' };
  };

  const propagate = (nodeId, inputEvent, eventIndex, visited = new Set(), incomingEdgeId = null) => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = nodesById.get(nodeId);
    if (!node) return;

    const t0 = nowMs();
    const res = evaluateNode(node, inputEvent);
    const durationMs = Math.max(0, Number((nowMs() - t0).toFixed(3)));
    recordMetric(nodeId, res.status, durationMs);

    const step = {
      stepIndex: steps.length,
      eventIndex,
      nodeId,
      incomingEdgeId,
      nodeLabel: node.data?.label || nodeId,
      nodeType: node.type,
      kind: node.data?.kind || node.type,
      engine: res.engine,
      status: res.status,
      note: res.note,
      error: res.error || null,
      durationMs,
      input: inputEvent,
      output: res.out,
    };
    steps.push(step);

    if (!res.out) return;

    trace.push({ nodeId, type: node.type, event: res.out });
    for (const edge of outgoingEdges.get(nodeId) || []) {
      edgeTraces.push({
        edgeId: edge.id,
        sourceId: edge.source,
        targetId: edge.target,
        event: res.out,
      });
      propagate(edge.target, res.out, eventIndex, new Set(visited), edge.id);
    }
  };

  for (let ei = 0; ei < list.length; ei += 1) {
    const evt = list[ei];
    for (const node of safeNodes) {
      if (SOURCE_TYPES.has(node.type)) {
        propagate(node.id, evt, ei);
      }
    }
  }

  return { trace, edgeTraces, actions, steps, nodeMetrics };
}

/**
 * Layered topological DAG auto-layout (left-to-right or top-to-bottom).
 */
export function autoLayoutGraph(
  nodes = [],
  edges = [],
  { direction = 'LR', rankSep = 300, nodeSep = 190, startX = 70, startY = 80 } = {}
) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  if (safeNodes.length === 0) return [];

  const depths = computeNodeDepths(safeNodes, edges);
  const layers = new Map();

  for (const node of safeNodes) {
    const rank = depths.get(node.id) ?? 0;
    if (!layers.has(rank)) layers.set(rank, []);
    layers.get(rank).push(node);
  }

  const maxLayerSize = Math.max(...[...layers.values()].map((arr) => arr.length), 1);
  const positioned = new Map();

  for (const [rank, group] of [...layers.entries()].sort((a, b) => a[0] - b[0])) {
    // Keep stable relative ordering by previous perpendicular coordinate
    const sorted = [...group].sort((a, b) => {
      const aCoord = direction === 'TB' ? (a.position?.x ?? 0) : (a.position?.y ?? 0);
      const bCoord = direction === 'TB' ? (b.position?.x ?? 0) : (b.position?.y ?? 0);
      return aCoord - bCoord;
    });
    const span = (maxLayerSize - sorted.length) * nodeSep * 0.5;
    sorted.forEach((node, idx) => {
      const pos =
        direction === 'TB'
          ? { x: Math.round(startX + span + idx * nodeSep), y: Math.round(startY + rank * rankSep) }
          : { x: Math.round(startX + rank * rankSep), y: Math.round(startY + span + idx * nodeSep) };
      positioned.set(node.id, { ...node, position: pos });
    });
  }

  return safeNodes.map((n) => positioned.get(n.id) || n);
}

/**
 * Pure immutable Undo/Redo history helpers.
 */
export function createHistoryState(maxDepth = 50) {
  return { past: [], future: [], maxDepth };
}

export function cloneSnapshot(nodes = [], edges = []) {
  return {
    nodes: nodes.map((n) => ({
      id: n.id,
      type: n.type,
      position: { x: n.position?.x ?? 0, y: n.position?.y ?? 0 },
      data: n.data ? JSON.parse(JSON.stringify(n.data)) : {},
    })),
    edges: edges.map((e) => ({
      ...e,
      ...(e.data ? { data: JSON.parse(JSON.stringify(e.data)) } : {}),
    })),
  };
}

export function pushHistory(history, currentSnapshot) {
  const maxDepth = history?.maxDepth || 50;
  const past = [...(history?.past || []), currentSnapshot].slice(-maxDepth);
  return { past, future: [], maxDepth };
}

export function undoHistory(history, currentSnapshot) {
  if (!history?.past?.length) return null;
  const past = history.past.slice(0, -1);
  const previous = history.past[history.past.length - 1];
  const future = [currentSnapshot, ...(history.future || [])].slice(0, history.maxDepth || 50);
  return {
    snapshot: previous,
    history: { past, future, maxDepth: history.maxDepth || 50 },
  };
}

export function redoHistory(history, currentSnapshot) {
  if (!history?.future?.length) return null;
  const next = history.future[0];
  const future = history.future.slice(1);
  const past = [...(history.past || []), currentSnapshot].slice(-(history.maxDepth || 50));
  return {
    snapshot: next,
    history: { past, future, maxDepth: history.maxDepth || 50 },
  };
}

/**
 * Clones a subset of nodes and rewires any edges connecting them internally.
 */
export function duplicateSelection(
  nodes = [],
  edges = [],
  selectedIds = [],
  offset = { x: 48, y: 48 }
) {
  const idSet = new Set(Array.isArray(selectedIds) ? selectedIds : [selectedIds]);
  const targets = nodes.filter((n) => idSet.has(n.id));
  if (targets.length === 0) return { nodes: [], edges: [] };

  const idMap = new Map();
  const working = [...nodes];
  const createdNodes = targets.map((node) => {
    const newId = generateNodeId(node.type, working);
    const cloned = {
      id: newId,
      type: node.type,
      position: {
        x: Math.round((node.position?.x ?? 0) + offset.x),
        y: Math.round((node.position?.y ?? 0) + offset.y),
      },
      data: node.data ? JSON.parse(JSON.stringify(node.data)) : {},
    };
    working.push(cloned);
    idMap.set(node.id, newId);
    return cloned;
  });

  const createdEdges = edges
    .filter((e) => idMap.has(e.source) && idMap.has(e.target))
    .map((e, i) => ({
      ...e,
      id: `e-${idMap.get(e.source)}-${idMap.get(e.target)}-${Date.now().toString(36)}-${i}`,
      source: idMap.get(e.source),
      target: idMap.get(e.target),
    }));

  return { nodes: createdNodes, edges: createdEdges };
}

/**
 * Validates and normalizes an imported JSON graph string or object.
 */
export function parseImportedGraph(raw) {
  const parsed = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const candidate = parsed?.graph && Array.isArray(parsed.graph.nodes) ? parsed.graph : parsed;
  if (!candidate || !Array.isArray(candidate.nodes)) {
    throw new Error('Invalid graph JSON: expected an object with a "nodes" array.');
  }

  const nodes = candidate.nodes.map((node, i) => ({
    id: String(node?.id || `node-${i + 1}`),
    type: String(node?.type || 'mathOperation'),
    position: {
      x: toNum(node?.position?.x, 80 + (i % 4) * 260),
      y: toNum(node?.position?.y, 120 + Math.floor(i / 4) * 180),
    },
    data: node?.data && typeof node.data === 'object' ? node.data : {},
  }));

  const edges = (Array.isArray(candidate.edges) ? candidate.edges : [])
    .filter((e) => e && e.source && e.target)
    .map((e, i) => ({
      id: String(e.id || `e-${e.source}-${e.target}-${i}`),
      source: String(e.source),
      target: String(e.target),
      sourceHandle: e.sourceHandle ?? null,
      targetHandle: e.targetHandle ?? null,
      type: e.type || 'smoothstep',
    }));

  return {
    name: String(candidate.name || parsed?.name || 'Imported Pipeline'),
    viewport: candidate.viewport || null,
    nodes,
    edges,
  };
}

/**
 * LocalStorage persistence helpers for zero-backend saved graphs.
 */
export function loadLocalGraphs(storage = typeof localStorage !== 'undefined' ? localStorage : null) {
  if (!storage) return [];
  try {
    const parsed = JSON.parse(storage.getItem(LOCAL_GRAPHS_KEY) || '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveLocalGraph(
  { id = null, name, graph },
  storage = typeof localStorage !== 'undefined' ? localStorage : null
) {
  const list = loadLocalGraphs(storage);
  const now = new Date().toISOString();
  let item;

  if (id && list.some((g) => String(g._id) === String(id))) {
    item = { _id: String(id), name, graph, updatedAt: now, localOnly: true };
    const next = list.map((g) => (String(g._id) === String(id) ? item : g));
    if (storage) storage.setItem(LOCAL_GRAPHS_KEY, JSON.stringify(next));
  } else {
    item = {
      _id: `local-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      name,
      graph,
      createdAt: now,
      updatedAt: now,
      localOnly: true,
    };
    const next = [item, ...list].slice(0, 50);
    if (storage) storage.setItem(LOCAL_GRAPHS_KEY, JSON.stringify(next));
  }
  return item;
}

export function deleteLocalGraph(
  id,
  storage = typeof localStorage !== 'undefined' ? localStorage : null
) {
  const list = loadLocalGraphs(storage);
  const next = list.filter((g) => String(g._id) !== String(id));
  if (storage) storage.setItem(LOCAL_GRAPHS_KEY, JSON.stringify(next));
  return next;
}

/**
 * Generates realistic synthetic telemetry values for the in-browser live simulator.
 */
export function generateSyntheticPoint(config = {}, tick = 0) {
  const {
    deviceId = 'turbine-01',
    metric = 'temperature',
    unit = 'C',
    waveform = 'sine',
    baseline = 74,
    amplitude = 18,
  } = config;

  let value;
  if (waveform === 'spike') {
    const spike = tick % 5 === 0 ? amplitude * 1.45 : (Math.sin(tick * 0.9) * amplitude * 0.25);
    value = baseline + spike;
  } else if (waveform === 'ramp') {
    const phase = (tick % 12) / 11;
    value = baseline - amplitude * 0.4 + phase * amplitude * 1.8;
  } else if (waveform === 'step') {
    value = (Math.floor(tick / 4) % 2 === 0) ? baseline - amplitude * 0.45 : baseline + amplitude * 0.95;
  } else {
    // sine wave with gentle deterministic harmonic jitter
    value = baseline + Math.sin(tick * 0.65) * amplitude + Math.cos(tick * 1.7) * (amplitude * 0.16);
  }

  return {
    deviceId,
    metric,
    unit,
    value: Number(value.toFixed(2)),
    timestamp: new Date().toISOString(),
    source: 'demo-stream',
  };
}
