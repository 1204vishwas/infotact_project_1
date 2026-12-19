/**
 * Utility functions for React Flow canvas drag-and-drop operations,
 * node generation, coordinate projection, and graph serialization.
 */

export const NODE_LIBRARY = [
  {
    category: 'Data Sources',
    icon: '📡',
    description: 'Ingress root nodes for sensors, simulators, and gateways',
    items: [
      {
        label: 'Sensor Source',
        type: 'dataSource',
        icon: '📡',
        desc: 'Physical edge IoT sensor telemetry',
        tag: 'sensor',
        defaults: { label: 'Turbine Sensor', kind: 'sensor', deviceId: 'turbine-01', metric: 'temperature', unit: 'C' },
      },
      {
        label: 'Simulator',
        type: 'dataSource',
        icon: '⚡',
        desc: 'Continuous synthetic data generator',
        tag: 'simulator',
        defaults: { label: 'Telemetry Simulator', kind: 'simulator', deviceId: 'sim-01', metric: 'temperature', unit: 'C' },
      },
      {
        label: 'IoT Gateway',
        type: 'dataSource',
        icon: '🌐',
        desc: 'Multiplexed edge hub & gateway',
        tag: 'gateway',
        defaults: { label: 'Factory Gateway', kind: 'gateway', deviceId: 'gw-floor-1', metric: 'vibration', unit: 'mm/s' },
      },
    ],
  },
  {
    category: 'Math Operations',
    icon: '🧮',
    description: 'Reactive stream transforms, filters, and window algorithms',
    items: [
      {
        label: 'Moving Average',
        type: 'mathOperation',
        icon: '📈',
        desc: 'Sliding window rolling average',
        tag: 'window',
        defaults: { label: 'Moving Average', kind: 'movingAverage', windowSize: 5 },
      },
      {
        label: 'Threshold Check',
        type: 'mathOperation',
        icon: '⚖️',
        desc: 'Evaluates >, >=, <, <=, between conditions',
        tag: 'filter',
        defaults: { label: 'Threshold Check', kind: 'threshold', operator: '>', threshold: 80, field: 'value' },
      },
      {
        label: 'Scale / Offset',
        type: 'mathOperation',
        icon: '✖️',
        desc: 'Linear transformation (x * factor + offset)',
        tag: 'scale',
        defaults: { label: 'Scale / Offset', kind: 'scale', factor: 1, offset: 0 },
      },
      {
        label: 'Delta',
        type: 'mathOperation',
        icon: 'Δ',
        desc: 'Differential step change detection',
        tag: 'differential',
        defaults: { label: 'Delta', kind: 'delta' },
      },
      {
        label: 'Rate of Change',
        type: 'mathOperation',
        icon: '⏱️',
        desc: 'Calculates rate of change per second (dv/dt)',
        tag: 'rate',
        defaults: { label: 'Rate of Change', kind: 'rateOfChange' },
      },
      {
        label: 'Min / Max Accumulator',
        type: 'mathOperation',
        icon: '📊',
        desc: 'Tracks running minimum or maximum peak',
        tag: 'extremum',
        defaults: { label: 'Max Peak Accumulator', kind: 'max' },
      },
      {
        label: 'Expression (WASM)',
        type: 'mathOperation',
        icon: '🚀',
        desc: 'User-defined formula compiled to WebAssembly bytecode (AST fallback for strings)',
        tag: 'wasm',
        defaults: {
          label: 'WASM Expression',
          kind: 'expression',
          expression: 'value > 80 ? value * 1.1 : value',
          mode: 'transform',
          outputField: 'value',
        },
      },
      {
        label: 'Sandboxed Script',
        type: 'mathOperation',
        icon: '🛡️',
        desc: 'Isolated VM JS rule with persistent state, CPU timeout & circuit breaker',
        tag: 'sandbox',
        defaults: {
          label: 'Custom Rule Script',
          kind: 'script',
          code: 'state.count = (state.count || 0) + 1;\nif (event.value <= 75) return false;\nreturn { ...event, alertCount: state.count };',
          timeoutMs: 15,
          maxErrors: 10,
        },
      },
      {
        label: 'Passthrough',
        type: 'mathOperation',
        icon: '⏩',
        desc: 'Passes stream events without modifications',
        tag: 'bypass',
        defaults: { label: 'Passthrough Filter', kind: 'passthrough' },
      },
    ],
  },
  {
    category: 'Action Triggers',
    icon: '⚡',
    description: 'Terminal sink nodes dispatching alerts across channels',
    items: [
      {
        label: 'SMS Alert',
        type: 'actionTrigger',
        icon: '📱',
        desc: 'Twilio SMS dispatch to on-call phone',
        tag: 'sms',
        defaults: { label: 'SMS Alert', kind: 'sms', channel: 'sms', target: '+10000000000', message: 'Threshold exceeded: {deviceId} {metric}={value}' },
      },
      {
        label: 'Webhook',
        type: 'actionTrigger',
        icon: '🌐',
        desc: 'HTTP POST/PUT/PATCH payload to external API or mock sink',
        tag: 'webhook',
        defaults: {
          label: 'Webhook Alert',
          kind: 'webhook',
          channel: 'webhook',
          method: 'POST',
          target: '/api/integrations/mock-webhook',
          url: '/api/integrations/mock-webhook',
          timeoutMs: 5000,
          retries: 1,
          cooldownMs: 0,
          message: 'Rule triggered for {deviceId}: {metric}={value}',
        },
      },
      {
        label: 'Email Alert',
        type: 'actionTrigger',
        icon: '✉️',
        desc: 'SMTP / SES email notification dispatch',
        tag: 'email',
        defaults: { label: 'Email Alert', kind: 'email', channel: 'email', target: 'ops@nexusflow.io', message: 'Critical alert: {metric} on {deviceId} reached {value}' },
      },
      {
        label: 'Log Trigger',
        type: 'actionTrigger',
        icon: '📜',
        desc: 'Appends event to audit log and system stdout',
        tag: 'log',
        defaults: { label: 'Log Alert', kind: 'log', channel: 'log', target: 'server-log', message: 'Rule triggered for {deviceId}' },
      },
      {
        label: 'Console Alert',
        type: 'actionTrigger',
        icon: '🔔',
        desc: 'WebSocket broadcast directly to Operator UI',
        tag: 'alert',
        defaults: { label: 'Live Console Alert', kind: 'alert', channel: 'alert', target: 'operator-console', message: 'Live anomaly: {deviceId} {metric}={value}' },
      },
    ],
  },
];

let globalIdCounter = 10;

export function generateNodeId(type, existingNodes = []) {
  const prefix =
    type === 'dataSource' || type === 'source'
      ? 'source'
      : type === 'mathOperation' || type === 'filter'
        ? 'math'
        : 'action';

  let id;
  do {
    globalIdCounter += 1;
    id = `${prefix}-${globalIdCounter}`;
  } while (existingNodes.some((n) => n.id === id));

  return id;
}

export function createCanvasNode(type, defaults = {}, position = { x: 100, y: 100 }, existingNodes = []) {
  const id = generateNodeId(type, existingNodes);
  return {
    id,
    type,
    position,
    data: { ...defaults },
  };
}

function toRoundedCoord(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n) || 0;
}

function toFiniteNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? (n || 0) : fallback;
}

function sanitizeJsonValue(value, seen = new WeakSet()) {
  if (value === null) return null;

  const t = typeof value;
  if (t === 'string' || t === 'boolean') return value;
  if (t === 'number') return Number.isFinite(value) ? (value || 0) : null;
  if (t === 'bigint') return value.toString();
  if (t === 'undefined' || t === 'function' || t === 'symbol') return undefined;

  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }

  if (seen.has(value)) return undefined;
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const sanitized = sanitizeJsonValue(item, seen);
        return sanitized === undefined ? null : sanitized;
      });
    }

    const out = {};
    for (const [key, entry] of Object.entries(value)) {
      const sanitized = sanitizeJsonValue(entry, seen);
      if (sanitized !== undefined) {
        out[key] = sanitized;
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function sanitizeJsonObject(value, extraSeen = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const seen = new WeakSet();
  for (const item of extraSeen) {
    if (item && typeof item === 'object') seen.add(item);
  }
  const sanitized = sanitizeJsonValue(value, seen);
  return sanitized && typeof sanitized === 'object' && !Array.isArray(sanitized) ? sanitized : {};
}

export function serializeGraph(nodes = [], edges = [], metadata = {}) {
  const safeNodes = Array.isArray(nodes) ? nodes : [];
  const safeEdges = Array.isArray(edges) ? edges : [];
  const safeMetadata = sanitizeJsonObject(metadata);
  const {
    nodes: _ignoredNodes,
    edges: _ignoredEdges,
    version: _ignoredVersion,
    viewport: rawViewport,
    ...restMetadata
  } = safeMetadata;

  const viewport =
    rawViewport && typeof rawViewport === 'object' && !Array.isArray(rawViewport)
      ? {
          x: toFiniteNumber(rawViewport.x, 0),
          y: toFiniteNumber(rawViewport.y, 0),
          zoom: toFiniteNumber(rawViewport.zoom, 1),
        }
      : undefined;

  return {
    version: 2,
    exportedAt: new Date().toISOString(),
    ...restMetadata,
    ...(viewport ? { viewport } : {}),
    nodes: safeNodes.map((node, index) => {
      const id = node?.id != null && String(node.id).trim() !== '' ? String(node.id).trim() : `node-${index}`;
      const type = String(node?.type ?? '').trim();
      return {
        id,
        type,
        position: {
          x: toRoundedCoord(node?.position?.x),
          y: toRoundedCoord(node?.position?.y),
        },
        data: sanitizeJsonObject(node?.data, node ? [node] : []),
      };
    }),
    edges: safeEdges.map((edge, index) => {
      const source = String(edge?.source ?? '').trim();
      const target = String(edge?.target ?? '').trim();
      const id =
        edge?.id != null && String(edge.id).trim() !== ''
          ? String(edge.id).trim()
          : `e-${source || 's'}-${target || 't'}-${index}`;
      const edgeData = sanitizeJsonObject(edge?.data, edge ? [edge] : []);
      return {
        id,
        source,
        target,
        sourceHandle: edge?.sourceHandle != null && String(edge.sourceHandle) !== '' ? String(edge.sourceHandle) : null,
        targetHandle: edge?.targetHandle != null && String(edge.targetHandle) !== '' ? String(edge.targetHandle) : null,
        type: edge?.type ? String(edge.type) : 'smoothstep',
        ...(edge?.animated !== undefined ? { animated: Boolean(edge.animated) } : {}),
        ...(Object.keys(edgeData).length > 0 ? { data: edgeData } : {}),
      };
    }),
  };
}

export function calculateDropPosition(event, reactFlowBounds, reactFlowInstance) {
  if (reactFlowInstance?.screenToFlowPosition) {
    return reactFlowInstance.screenToFlowPosition({
      x: event.clientX,
      y: event.clientY,
    });
  }

  if (reactFlowInstance?.project && reactFlowBounds) {
    return reactFlowInstance.project({
      x: event.clientX - reactFlowBounds.left,
      y: event.clientY - reactFlowBounds.top,
    });
  }

  return { x: 200, y: 150 };
}
