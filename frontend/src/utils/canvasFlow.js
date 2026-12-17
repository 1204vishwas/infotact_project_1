/**
 * Client-side flow trace wave builder & lightweight local pipeline evaluator
 * for driving real-time wire/node glow feedback on the React Flow canvas.
 */

const SOURCE_TYPES = new Set(['dataSource', 'source', 'sensor', 'simulator', 'gateway']);
const MATH_TYPES = new Set(['mathOperation', 'filter', 'math', 'operation', 'transform']);
const ACTION_TYPES = new Set(['actionTrigger', 'action', 'trigger', 'sink', 'alert']);

function toNum(value, fallback = 0) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function compareOp(operator, left, right, secondary = null) {
  const op = String(operator || '>').trim();
  switch (op) {
    case '>':
      return left > right;
    case '>=':
      return left >= right;
    case '<':
      return left < right;
    case '<=':
      return left <= right;
    case '==':
    case '===':
      return left === right;
    case '!=':
    case '!==':
      return left !== right;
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

export function matchesLocalSource(node, event) {
  if (!event || typeof event !== 'object') return false;
  const nodeDevice = node?.data?.deviceId;
  const nodeMetric = node?.data?.metric;
  const evDevice = event.deviceId ?? event?.metadata?.deviceId;
  const evMetric = event.metric ?? event?.metadata?.metric;

  if (nodeDevice && nodeDevice !== '*' && String(evDevice) !== String(nodeDevice)) {
    return false;
  }
  if (nodeMetric && nodeMetric !== '*' && String(evMetric) !== String(nodeMetric)) {
    return false;
  }
  return true;
}

/**
 * Computes topological hop depth for each node starting from source/root nodes.
 */
export function computeNodeDepths(nodes = [], edges = []) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const depths = new Map();
  const inDegree = new Map(safeNodes.map((n) => [n.id, 0]));
  const outgoing = new Map(safeNodes.map((n) => [n.id, []]));

  for (const edge of safeEdges) {
    if (!inDegree.has(edge.source) || !inDegree.has(edge.target)) continue;
    outgoing.get(edge.source).push(edge.target);
    inDegree.set(edge.target, (inDegree.get(edge.target) || 0) + 1);
  }

  const queue = [];
  for (const node of safeNodes) {
    if (SOURCE_TYPES.has(node.type) || (inDegree.get(node.id) || 0) === 0) {
      depths.set(node.id, 0);
      queue.push(node.id);
    }
  }

  const maxDepth = Math.max(safeNodes.length, 1);
  while (queue.length > 0) {
    const current = queue.shift();
    const d = depths.get(current) ?? 0;
    if (d >= maxDepth) continue;
    for (const next of outgoing.get(current) || []) {
      const prev = depths.get(next);
      if (prev === undefined || d + 1 > prev) {
        depths.set(next, d + 1);
        queue.push(next);
      }
    }
  }

  for (const node of safeNodes) {
    if (!depths.has(node.id)) depths.set(node.id, 0);
  }
  return depths;
}

/**
 * Converts simulation or trace results `{ trace, edgeTraces, actions }` into
 * hop-ordered animation waves so data visibly propagates along wires.
 */
export function buildTraceWaves(
  nodes = [],
  edges = [],
  { trace = [], edgeTraces = [], actions = [] } = {},
  { stepDelayMs = 170 } = {}
) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const depths = computeNodeDepths(safeNodes, safeEdges);
  const nodesById = new Map(safeNodes.map((n) => [n.id, n]));
  const edgesById = new Map(safeEdges.map((e) => [e.id, e]));

  const nodeStats = new Map();
  for (const item of trace) {
    if (!item?.nodeId) continue;
    const prev = nodeStats.get(item.nodeId);
    const val = item.event?.value ?? item.value ?? prev?.value ?? null;
    nodeStats.set(item.nodeId, {
      nodeId: item.nodeId,
      count: (prev?.count || 0) + 1,
      value: val,
      metric: item.event?.metric ?? item.metric ?? prev?.metric ?? null,
      unit: item.event?.unit ?? item.unit ?? prev?.unit ?? null,
      status: 'active',
    });
  }

  const actionByNode = new Map();
  for (const action of actions) {
    if (!action?.nodeId) continue;
    actionByNode.set(action.nodeId, {
      severity: action.severity || 'critical',
      message: action.message || null,
      count: (actionByNode.get(action.nodeId)?.count || 0) + 1,
    });
  }

  const edgeStats = new Map();
  const touchedTargets = new Set();
  for (const item of edgeTraces) {
    if (!item) continue;
    const matchedEdge =
      (item.edgeId && edgesById.get(item.edgeId)) ||
      safeEdges.find((e) => e.source === item.sourceId && e.target === item.targetId);
    const resolvedId = matchedEdge?.id || item.edgeId;
    if (!resolvedId) continue;
    const sourceId = matchedEdge?.source || item.sourceId;
    const targetId = matchedEdge?.target || item.targetId;
    touchedTargets.add(targetId);

    const prev = edgeStats.get(resolvedId);
    edgeStats.set(resolvedId, {
      edgeId: resolvedId,
      sourceId,
      targetId,
      count: (prev?.count || 0) + 1,
      value: item.event?.value ?? item.value ?? prev?.value ?? null,
      metric: item.event?.metric ?? item.metric ?? prev?.metric ?? null,
      unit: item.event?.unit ?? item.unit ?? prev?.unit ?? null,
      isAlert: ACTION_TYPES.has(nodesById.get(targetId)?.type),
    });
  }

  // Mark math/filter nodes that received input along a wire but produced 0 outputs
  for (const targetId of touchedTargets) {
    if (!nodeStats.has(targetId)) {
      const targetNode = nodesById.get(targetId);
      if (targetNode && MATH_TYPES.has(targetNode.type)) {
        nodeStats.set(targetId, {
          nodeId: targetId,
          count: 0,
          value: null,
          metric: null,
          unit: null,
          status: 'filtered',
        });
      }
    }
  }

  const waveMap = new Map();
  const ensureWave = (step) => {
    if (!waveMap.has(step)) {
      waveMap.set(step, { step, delayMs: step * stepDelayMs, nodes: [], edges: [] });
    }
    return waveMap.get(step);
  };

  for (const stat of nodeStats.values()) {
    const depth = depths.get(stat.nodeId) ?? 0;
    const step = depth * 2;
    const actionInfo = actionByNode.get(stat.nodeId);
    ensureWave(step).nodes.push({
      ...stat,
      ...(actionInfo
        ? { status: 'alert', severity: actionInfo.severity, alertCount: actionInfo.count }
        : {}),
    });
  }

  for (const edgeStat of edgeStats.values()) {
    const sourceDepth = depths.get(edgeStat.sourceId) ?? 0;
    const step = sourceDepth * 2 + 1;
    ensureWave(step).edges.push(edgeStat);
  }

  return [...waveMap.values()].sort((a, b) => a.step - b.step);
}

/**
 * Converts a live WebSocket `flow.trace` batch into staggered directional waves.
 */
export function buildLiveFlowWaves(nodes = [], edges = [], flowPayload = {}, { stepDelayMs = 85 } = {}) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const trace = [];
  const edgeTraces = [];
  const actions = [];

  for (const n of flowPayload.nodes || []) {
    if (!n?.nodeId) continue;
    const times = Math.min(Math.max(Number(n.count) || 1, 1), 3);
    for (let i = 0; i < times; i += 1) {
      trace.push({
        nodeId: n.nodeId,
        value: n.lastValue,
        metric: n.metric,
        unit: n.unit,
      });
    }
    if (ACTION_TYPES.has(n.nodeType)) {
      actions.push({ nodeId: n.nodeId, severity: 'critical' });
    }
  }

  for (const e of flowPayload.edges || []) {
    if (!e) continue;
    const times = Math.min(Math.max(Number(e.count) || 1, 1), 3);
    for (let i = 0; i < times; i += 1) {
      edgeTraces.push({
        edgeId: e.edgeId,
        sourceId: e.sourceId,
        targetId: e.targetId,
        value: e.lastValue,
        metric: e.metric,
        unit: e.unit,
      });
    }
  }

  return buildTraceWaves(safeNodes, safeEdges, { trace, edgeTraces, actions }, { stepDelayMs });
}

/**
 * Evaluates a batch of telemetry points locally against the React Flow graph
 * (for offline simulation and Demo Stream visual feedback).
 */
export function evaluateLocalFlow(nodes = [], edges = [], events = []) {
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

  const nodeState = new Map();
  const trace = [];
  const edgeTraces = [];
  const actions = [];

  const transformNode = (node, evt) => {
    if (!node) return null;
    if (SOURCE_TYPES.has(node.type)) {
      if (!matchesLocalSource(node, evt)) return null;
      return {
        timestamp: evt.timestamp || new Date().toISOString(),
        deviceId: evt.deviceId ?? node.data?.deviceId ?? null,
        metric: evt.metric ?? node.data?.metric ?? null,
        unit: evt.unit ?? node.data?.unit ?? null,
        value: toNum(evt.value),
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
        return { ...evt, value: avg };
      }

      if (kind === 'threshold' || kind === 'comparison' || node.type === 'filter') {
        const field = String(node.data?.field || 'value');
        const operator = String(node.data?.operator || '>');
        const threshold = toNum(node.data?.threshold, 80);
        const secondary = node.data?.secondaryThreshold != null ? toNum(node.data.secondaryThreshold, threshold) : null;
        const candidate = toNum(evt[field], val);
        return compareOp(operator, candidate, threshold, secondary) ? { ...evt } : null;
      }

      if (kind === 'scale') {
        const factor = toNum(node.data?.factor, 1);
        const offset = toNum(node.data?.offset, 0);
        return { ...evt, value: val * factor + offset };
      }

      if (kind === 'delta') {
        const delta = state.hasPrev ? val - state.prev : 0;
        state.hasPrev = true;
        state.prev = val;
        nodeState.set(node.id, state);
        return { ...evt, value: val, delta };
      }

      if (kind === 'rateOfChange') {
        const time = evt.timestamp ? new Date(evt.timestamp).getTime() : Date.now();
        let rate = 0;
        if (state.hasPrev) {
          const dt = (time - state.prevTime) / 1000;
          rate = dt > 0 ? (val - state.prev) / dt : 0;
        }
        state.hasPrev = true;
        state.prev = val;
        state.prevTime = time;
        nodeState.set(node.id, state);
        return { ...evt, rateOfChange: rate };
      }

      if (kind === 'min' || kind === 'max') {
        const extremum = state.hasPrev
          ? (kind === 'min' ? Math.min(state.extremum, val) : Math.max(state.extremum, val))
          : val;
        state.hasPrev = true;
        state.extremum = extremum;
        nodeState.set(node.id, state);
        return { ...evt, [kind]: extremum };
      }

      return { ...evt };
    }

    if (ACTION_TYPES.has(node.type)) {
      actions.push({
        nodeId: node.id,
        severity: node.data?.severity || 'critical',
        message: node.data?.message || `Alert from ${node.id}`,
        payload: evt,
      });
      return evt;
    }

    return evt;
  };

  const propagate = (nodeId, inputEvent, visited = new Set()) => {
    if (visited.has(nodeId)) return;
    visited.add(nodeId);
    const node = nodesById.get(nodeId);
    const outEvt = transformNode(node, inputEvent);
    if (!outEvt) return;

    trace.push({ nodeId, type: node.type, event: outEvt });
    for (const edge of outgoingEdges.get(nodeId) || []) {
      edgeTraces.push({
        edgeId: edge.id,
        sourceId: edge.source,
        targetId: edge.target,
        event: outEvt,
      });
      propagate(edge.target, outEvt, new Set(visited));
    }
  };

  for (const evt of list) {
    for (const node of safeNodes) {
      if (SOURCE_TYPES.has(node.type)) {
        propagate(node.id, evt);
      }
    }
  }

  return { trace, edgeTraces, actions };
}
