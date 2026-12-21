import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import ReactFlow, {
  addEdge,
  Background,
  Controls,
  MiniMap,
  Panel,
  ReactFlowProvider,
  useEdgesState,
  useNodesState,
} from 'reactflow';
import 'reactflow/dist/style.css';
import { DataSourceNode } from '../nodes/DataSourceNode';
import { MathOperationNode } from '../nodes/MathOperationNode';
import { ActionTriggerNode } from '../nodes/ActionTriggerNode';
import { GlowingFlowEdge } from '../edges/GlowingFlowEdge';
import {
  CanvasActivityProvider,
  useCanvasActivityActions,
  useCanvasActivityMeta,
} from '../context/CanvasActivityContext';
import { LiveDashboardPanel } from '../components/dashboard/LiveDashboardPanel';
import { SvgStreamAreaChart } from '../components/dashboard/SvgStreamAreaChart';
import { useRealtime } from '../hooks/useRealtime';
import { useAuth } from '../hooks/useAuth';
import {
  NODE_LIBRARY,
  createCanvasNode,
  serializeGraph,
  calculateDropPosition,
} from '../utils/canvas';
import {
  buildLiveFlowWaves,
  buildTraceWaves,
  evaluateLocalFlow,
} from '../utils/canvasFlow';
import { validateExpressionDsl } from '../utils/expressionDsl';
import {
  autoLayoutGraph,
  cloneSnapshot,
  compileGraphLocal,
  createHistoryState,
  deleteLocalGraph,
  duplicateSelection,
  evaluateGraphWithTrace,
  generateSyntheticPoint,
  loadLocalGraphs,
  parseImportedGraph,
  pushHistory,
  redoHistory,
  saveLocalGraph,
  undoHistory,
  validateGraphLocal,
} from '../utils/browserIde';
import { CommandPaletteModal } from '../components/ide/CommandPaletteModal';
import { StepDebuggerPanel } from '../components/ide/StepDebuggerPanel';
import { LiveSimulatorBar } from '../components/ide/LiveSimulatorBar';
import { buildSingleSeriesData, extractGraphThresholds } from '../utils/streamDashboard';

const API_BASE = (import.meta.env.VITE_API_BASE_URL ?? '').replace(/\/$/, '');

const PRESET_TEMPLATES = {
  default: {
    name: 'Turbine Overheat Pipeline',
    nodes: [
      {
        id: 'source-1',
        type: 'dataSource',
        position: { x: 80, y: 180 },
        data: { label: 'Turbine Sensor', kind: 'sensor', deviceId: 'turbine-01', metric: 'temperature', unit: 'C' },
      },
      {
        id: 'math-1',
        type: 'mathOperation',
        position: { x: 360, y: 120 },
        data: { label: 'Moving Average', kind: 'movingAverage', windowSize: 5 },
      },
      {
        id: 'math-2',
        type: 'mathOperation',
        position: { x: 360, y: 280 },
        data: { label: 'Threshold Check', kind: 'threshold', operator: '>', threshold: 80, field: 'value' },
      },
      {
        id: 'action-1',
        type: 'actionTrigger',
        position: { x: 660, y: 200 },
        data: { label: 'SMS Alert', kind: 'sms', channel: 'sms', target: '+10000000000', message: 'Turbine temperature above threshold' },
      },
    ],
    edges: [
      { id: 'e-source-ma', source: 'source-1', target: 'math-1', type: 'smoothstep' },
      { id: 'e-ma-th', source: 'math-1', target: 'math-2', type: 'smoothstep' },
      { id: 'e-th-action', source: 'math-2', target: 'action-1', type: 'smoothstep' },
    ],
  },
  anomaly: {
    name: 'Vibration Anomaly Spike',
    nodes: [
      {
        id: 'source-1',
        type: 'dataSource',
        position: { x: 80, y: 180 },
        data: { label: 'Floor 1 Gateway', kind: 'gateway', deviceId: 'gw-floor-1', metric: 'vibration', unit: 'mm/s' },
      },
      {
        id: 'math-1',
        type: 'mathOperation',
        position: { x: 360, y: 180 },
        data: { label: 'Delta Spike Detection', kind: 'delta' },
      },
      {
        id: 'action-1',
        type: 'actionTrigger',
        position: { x: 660, y: 180 },
        data: {
          label: 'Webhook Alert',
          kind: 'webhook',
          channel: 'webhook',
          method: 'POST',
          target: '/api/integrations/mock-webhook',
          url: '/api/integrations/mock-webhook',
          retries: 1,
          timeoutMs: 5000,
          message: 'Vibration anomaly detected: {deviceId} {metric}={value}',
        },
      },
    ],
    edges: [
      { id: 'e-vibe-delta', source: 'source-1', target: 'math-1', type: 'smoothstep' },
      { id: 'e-delta-hook', source: 'math-1', target: 'action-1', type: 'smoothstep' },
    ],
  },
  expression: {
    name: 'Dynamic Expression Pipeline',
    nodes: [
      {
        id: 'source-1',
        type: 'dataSource',
        position: { x: 60, y: 180 },
        data: { label: 'Boiler Sensor', kind: 'sensor', deviceId: 'boiler-02', metric: 'temperature', unit: 'C' },
      },
      {
        id: 'math-1',
        type: 'mathOperation',
        position: { x: 350, y: 180 },
        data: {
          label: 'Normalize & Clamp',
          kind: 'expression',
          expression: 'round(clamp(value * 1.08 + 2, 0, 140), 1)',
          mode: 'transform',
          outputField: 'value',
        },
      },
      {
        id: 'math-2',
        type: 'mathOperation',
        position: { x: 650, y: 180 },
        data: {
          label: 'Expression Filter',
          kind: 'expression',
          expression: 'value >= 88',
          mode: 'filter',
          outputField: 'value',
        },
      },
      {
        id: 'action-1',
        type: 'actionTrigger',
        position: { x: 960, y: 180 },
        data: {
          label: 'Console Alert',
          kind: 'alert',
          channel: 'alert',
          severity: 'critical',
          target: 'operator-console',
          message: 'High normalized temp on {deviceId}: {metric}={value} C',
        },
      },
    ],
    edges: [
      { id: 'e-expr-1', source: 'source-1', target: 'math-1', type: 'smoothstep' },
      { id: 'e-expr-2', source: 'math-1', target: 'math-2', type: 'smoothstep' },
      { id: 'e-expr-3', source: 'math-2', target: 'action-1', type: 'smoothstep' },
    ],
  },
  fanout: {
    name: 'Multi-Channel Fan-Out',
    nodes: [
      {
        id: 'source-1',
        type: 'dataSource',
        position: { x: 50, y: 200 },
        data: { label: 'Reactor Core', kind: 'sensor', deviceId: 'reactor-01', metric: 'temperature', unit: 'C' },
      },
      {
        id: 'math-1',
        type: 'mathOperation',
        position: { x: 330, y: 200 },
        data: { label: 'Smoothing Window', kind: 'movingAverage', windowSize: 3 },
      },
      {
        id: 'math-warn',
        type: 'mathOperation',
        position: { x: 620, y: 90 },
        data: { label: 'Warning Gate', kind: 'threshold', operator: '>=', threshold: 78, field: 'value' },
      },
      {
        id: 'math-crit',
        type: 'mathOperation',
        position: { x: 620, y: 310 },
        data: { label: 'Critical Gate', kind: 'threshold', operator: '>', threshold: 90, field: 'value' },
      },
      {
        id: 'action-email',
        type: 'actionTrigger',
        position: { x: 920, y: 90 },
        data: {
          label: 'Ops Warning Email',
          kind: 'email',
          channel: 'email',
          severity: 'warning',
          target: 'ops@nexusflow.io',
          message: 'Warning: {deviceId} {metric}={value}',
        },
      },
      {
        id: 'action-sms',
        type: 'actionTrigger',
        position: { x: 920, y: 310 },
        data: {
          label: 'On-Call SMS',
          kind: 'sms',
          channel: 'sms',
          severity: 'critical',
          target: '+15550192834',
          message: 'CRITICAL: {deviceId} {metric}={value}',
        },
      },
    ],
    edges: [
      { id: 'e-fo-1', source: 'source-1', target: 'math-1', type: 'smoothstep' },
      { id: 'e-fo-2', source: 'math-1', target: 'math-warn', type: 'smoothstep' },
      { id: 'e-fo-3', source: 'math-1', target: 'math-crit', type: 'smoothstep' },
      { id: 'e-fo-4', source: 'math-warn', target: 'action-email', type: 'smoothstep' },
      { id: 'e-fo-5', source: 'math-crit', target: 'action-sms', type: 'smoothstep' },
    ],
  },
};

const initialNodes = PRESET_TEMPLATES.default.nodes;
const initialEdges = PRESET_TEMPLATES.default.edges;

function toNumberOr(value, fallback) {
  if (value === '' || value === null || value === undefined) return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? '—' : date.toLocaleTimeString();
}

function AlertsPanel({ alerts, isActive }) {
  if (alerts.length === 0) {
    return (
      <div className="panel-empty">
        {isActive
          ? 'Rule is active. Waiting for matching telemetry to trigger an alert.'
          : 'Rule is idle. Activate a graph, then push test telemetry.'}
      </div>
    );
  }

  return (
    <div className="alert-list">
      {alerts.map((alert, index) => {
        const value = Number(alert.payload?.value);
        const delivery = alert.delivery;
        return (
          <div className="alert-item" key={alert._id || alert.id || `${alert.nodeId}-${index}`}>
            <div className="alert-top">
              <div className="alert-badges">
                <span className={`alert-kind ${alert.kind || 'log'}`}>{alert.kind || 'alert'}</span>
                {delivery?.status && (
                  <span className={`delivery-pill status-${delivery.status}`} title={delivery.error || `Delivery ${delivery.status}`}>
                    {delivery.status}
                    {delivery.httpStatus ? ` (${delivery.httpStatus})` : ''}
                    {delivery.messageId ? ` · ${delivery.messageId.slice(0, 10)}` : ''}
                  </span>
                )}
              </div>
              <span className="alert-time">{formatTime(alert.triggeredAt || alert.createdAt)}</span>
            </div>
            <div className="alert-message">{alert.message || 'Alert triggered'}</div>
            <div className="alert-meta">
              {alert.ruleName ? `${alert.ruleName} · ` : ''}{alert.label || alert.nodeId} → {alert.target || 'n/a'}
            </div>
            {Number.isFinite(value) ? (
              <div className="alert-meta">
                value: {value.toFixed(2)} {alert.payload?.unit || ''}
                {Number.isFinite(delivery?.latencyMs) && delivery?.status !== 'skipped' ? ` · ${delivery.latencyMs}ms` : ''}
              </div>
            ) : null}
            {delivery?.error ? (
              <div className="alert-delivery-error">{delivery.error}</div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

function IntegrationsPanel({
  deliveries,
  mockSms,
  mockWebhooks,
  loading,
  onRefresh,
  onClearSms,
  onClearWebhooks,
}) {
  const [subTab, setSubTab] = useState('deliveries');

  return (
    <div className="integrations-panel">
      <div className="integrations-subbar">
        <div className="tab-row" role="tablist" aria-label="Integration log views">
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'deliveries'}
            className={`tab ${subTab === 'deliveries' ? 'active' : ''}`}
            onClick={() => setSubTab('deliveries')}
          >
            Deliveries ({deliveries.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'sms'}
            className={`tab ${subTab === 'sms' ? 'active' : ''}`}
            onClick={() => setSubTab('sms')}
          >
            Mock SMS ({mockSms.length})
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={subTab === 'sink'}
            className={`tab ${subTab === 'sink' ? 'active' : ''}`}
            onClick={() => setSubTab('sink')}
          >
            Webhook Sink ({mockWebhooks.length})
          </button>
        </div>
        <div className="header-actions">
          <button type="button" onClick={() => onRefresh?.({ manual: true })} disabled={loading} title="Refresh integration logs">
            {loading ? 'Refreshing…' : 'Refresh'}
          </button>
          {subTab === 'sms' && mockSms.length > 0 && (
            <button type="button" onClick={onClearSms}>Clear</button>
          )}
          {subTab === 'sink' && mockWebhooks.length > 0 && (
            <button type="button" onClick={onClearWebhooks}>Clear</button>
          )}
        </div>
      </div>

      {subTab === 'deliveries' && (
        deliveries.length === 0 ? (
          <div className="panel-empty">
            No outbound deliveries yet. Activate a Webhook, SMS, or Email rule and push telemetry, or click <strong>Test Action</strong> on an Action Trigger node.
          </div>
        ) : (
          <div className="alert-list">
            {deliveries.map((item) => (
              <div className="alert-item" key={item.deliveryId || item._id}>
                <div className="alert-top">
                  <div className="alert-badges">
                    <span className={`alert-kind ${item.channel || 'log'}`}>{item.channel}</span>
                    <span className={`delivery-pill status-${item.status}`}>
                      {item.status}
                      {item.httpStatus ? ` (${item.httpStatus})` : ''}
                    </span>
                  </div>
                  <span className="alert-time">{formatTime(item.dispatchedAt)}</span>
                </div>
                <div className="alert-message">{item.message || 'Outbound alert'}</div>
                <div className="alert-meta">
                  {item.method ? `${item.method} ` : ''}{item.target || 'local'} · {item.attempts ?? 0} attempt(s) · {item.latencyMs ?? 0}ms
                </div>
                {item.messageId && (
                  <div className="alert-meta">Message ID: <code>{item.messageId}</code></div>
                )}
                {item.error && <div className="alert-delivery-error">{item.error}</div>}
              </div>
            ))}
          </div>
        )
      )}

      {subTab === 'sms' && (
        mockSms.length === 0 ? (
          <div className="panel-empty">
            Mock SMS inbox is empty. Trigger an SMS Action node to inspect simulated SMS dispatches here.
          </div>
        ) : (
          <div className="alert-list">
            {mockSms.map((sms) => (
              <div className="alert-item" key={sms.messageId || sms.id}>
                <div className="alert-top">
                  <div className="alert-badges">
                    <span className="alert-kind sms">SMS</span>
                    <span className={`delivery-pill status-${sms.status}`}>{sms.status}</span>
                  </div>
                  <span className="alert-time">{formatTime(sms.sentAt)}</span>
                </div>
                <div className="alert-message">{sms.message}</div>
                <div className="alert-meta">
                  To: <strong>{sms.to}</strong> · From: {sms.from} · {sms.segments} seg
                </div>
                <div className="alert-meta">SID: <code>{sms.messageId}</code></div>
                {sms.error && <div className="alert-delivery-error">{sms.error}</div>}
              </div>
            ))}
          </div>
        )
      )}

      {subTab === 'sink' && (
        mockWebhooks.length === 0 ? (
          <div className="panel-empty">
            Built-in Webhook Sink at <code>/api/integrations/mock-webhook</code> has not received any HTTP payloads yet.
          </div>
        ) : (
          <div className="alert-list">
            {mockWebhooks.map((hook) => (
              <div className="alert-item" key={hook.receiptId}>
                <div className="alert-top">
                  <div className="alert-badges">
                    <span className="alert-kind webhook">{hook.method || 'POST'}</span>
                    {hook.signaturePresent && (
                      <span className={`delivery-pill ${hook.signatureValid === false ? 'status-failed' : 'status-delivered'}`}>
                        {hook.signatureValid === false ? 'HMAC invalid' : 'HMAC signed'}
                      </span>
                    )}
                  </div>
                  <span className="alert-time">{formatTime(hook.receivedAt)}</span>
                </div>
                <div className="alert-meta">
                  Event: <code>{hook.event}</code> · Delivery: <code>{hook.deliveryId || 'n/a'}</code>
                </div>
                <pre className="webhook-sink-body">{JSON.stringify(hook.body, null, 2)}</pre>
              </div>
            ))}
          </div>
        )
      )}
    </div>
  );
}

function TelemetryPanel({ points, series = [], nodes = [], onOpenDashboard }) {
  const miniData = useMemo(
    () => buildSingleSeriesData(series, { seriesKey: 'all', maxPoints: 30, movingAvgWindow: 5 }),
    [series]
  );
  const thresholds = useMemo(() => extractGraphThresholds(nodes), [nodes]);

  if (points.length === 0) {
    return (
      <div className="panel-empty">
        No live telemetry yet. Activate a rule, then push test telemetry, run the simulator, or{' '}
        <button type="button" className="inline-link-btn" onClick={onOpenDashboard}>
          open Live Dashboard
        </button>.
      </div>
    );
  }

  return (
    <div className="telemetry-panel-stack">
      <div className="telemetry-mini-chart">
        <div className="telemetry-mini-head">
          <span>Live Stream ({miniData.length} pts)</span>
          {onOpenDashboard && (
            <button type="button" className="inline-link-btn" onClick={onOpenDashboard}>
              Expand Dashboard →
            </button>
          )}
        </div>
        <SvgStreamAreaChart
          data={miniData}
          thresholds={thresholds}
          showMovingAvg
          height={130}
          compact
        />
      </div>
      <div className="telemetry-list">
        {points.slice(0, 80).map((point, index) => (
          <div className="telemetry-row" key={`${point.timestamp}-${point.deviceId}-${point.metric}-${index}`}>
            <span className="telemetry-time">{formatTime(point.timestamp)}</span>
            <span className="telemetry-device">{point.deviceId}</span>
            <span className="telemetry-metric">{point.metric}</span>
            <span className="telemetry-value">{Number(point.value).toFixed(2)} {point.unit || ''}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function NodeConfigPanel({ node, onChange, onTestIntegration, testBusy, testResult }) {
  if (!node) {
    return <div className="config-empty">Select a node to configure its properties.</div>;
  }
  const { type, data } = node;
  const update = (patch) => onChange(node.id, { ...data, ...patch });
  const actionKind = data.kind || data.channel || 'sms';

  return (
    <div className="config-form">
      <div className="config-row">
        <label>Node ID</label>
        <input value={node.id} disabled />
      </div>
      <div className="config-row">
        <label>Label</label>
        <input value={data.label || ''} onChange={(e) => update({ label: e.target.value })} />
      </div>

      {type === 'dataSource' && (
        <>
          <div className="config-row">
            <label>Source Kind</label>
            <select value={data.kind || 'sensor'} onChange={(e) => update({ kind: e.target.value })}>
              <option value="sensor">Sensor</option>
              <option value="simulator">Simulator</option>
              <option value="gateway">Gateway</option>
            </select>
          </div>
          <div className="config-row">
            <label>Device ID</label>
            <input value={data.deviceId || ''} onChange={(e) => update({ deviceId: e.target.value })} />
          </div>
          <div className="config-row">
            <label>Metric</label>
            <input value={data.metric || ''} onChange={(e) => update({ metric: e.target.value })} />
          </div>
          <div className="config-row">
            <label>Unit</label>
            <input value={data.unit || ''} onChange={(e) => update({ unit: e.target.value })} />
          </div>
        </>
      )}

      {type === 'mathOperation' && (
        <>
          <div className="config-row">
            <label>Operation Kind</label>
            <select value={data.kind || 'threshold'} onChange={(e) => update({ kind: e.target.value })}>
              <option value="movingAverage">Moving Average</option>
              <option value="threshold">Threshold / Comparison</option>
              <option value="scale">Scale / Offset</option>
              <option value="delta">Delta (Step Change)</option>
              <option value="rateOfChange">Rate of Change (dv/dt)</option>
              <option value="min">Minimum Accumulator</option>
              <option value="max">Maximum Accumulator</option>
              <option value="expression">Custom Expression (WASM / AST)</option>
              <option value="script">Sandboxed Script (Isolated VM)</option>
              <option value="passthrough">Passthrough</option>
            </select>
          </div>
          {(data.kind === 'movingAverage') && (
            <div className="config-row">
              <label>Window Size</label>
              <input type="number" min="1" value={data.windowSize ?? 5} onChange={(e) => update({ windowSize: toNumberOr(e.target.value, 5) })} />
            </div>
          )}
          {(data.kind === 'threshold' || !data.kind) && (
            <>
              <div className="config-row">
                <label>Field</label>
                <input value={data.field || 'value'} onChange={(e) => update({ field: e.target.value })} />
              </div>
              <div className="config-row two-col">
                <div>
                  <label>Operator</label>
                  <select value={data.operator || '>'} onChange={(e) => update({ operator: e.target.value })}>
                    <option value=">">&gt;</option>
                    <option value=">=">&gt;=</option>
                    <option value="<">&lt;</option>
                    <option value="<=">&lt;=</option>
                    <option value="==">==</option>
                    <option value="!=">!=</option>
                    <option value="between">between</option>
                    <option value="outside">outside</option>
                  </select>
                </div>
                <div>
                  <label>Threshold</label>
                  <input type="number" value={data.threshold ?? 80} onChange={(e) => update({ threshold: toNumberOr(e.target.value, 80) })} />
                </div>
              </div>
              {(data.operator === 'between' || data.operator === 'outside') && (
                <div className="config-row">
                  <label>Secondary Threshold (Upper Bound)</label>
                  <input
                    type="number"
                    value={data.secondaryThreshold ?? 100}
                    onChange={(e) => update({ secondaryThreshold: toNumberOr(e.target.value, 100) })}
                  />
                </div>
              )}
            </>
          )}
          {data.kind === 'scale' && (
            <div className="config-row two-col">
              <div>
                <label>Factor</label>
                <input type="number" value={data.factor ?? 1} onChange={(e) => update({ factor: toNumberOr(e.target.value, 1) })} />
              </div>
              <div>
                <label>Offset</label>
                <input type="number" value={data.offset ?? 0} onChange={(e) => update({ offset: toNumberOr(e.target.value, 0) })} />
              </div>
            </div>
          )}
          {data.kind === 'delta' && <div className="config-note">Emits change from previous value (adds <code>delta</code>).</div>}
          {data.kind === 'rateOfChange' && <div className="config-note">Calculates first derivative per second (adds <code>rateOfChange</code>).</div>}
          {(data.kind === 'min' || data.kind === 'max') && <div className="config-note">Tracks historic running {data.kind === 'min' ? 'minimum' : 'maximum'} value.</div>}
          {data.kind === 'expression' && (
            <>
              <div className="config-row">
                <label>Expression Formula</label>
                <textarea
                  rows={3}
                  style={{ fontFamily: 'monospace', fontSize: '0.8rem' }}
                  placeholder="value > 80 && delta > 5 ? value * 1.15 : value"
                  value={data.expression || ''}
                  onChange={(e) => update({ expression: e.target.value })}
                />
                {(() => {
                  const check = validateExpressionDsl(data.expression || '');
                  return (
                    <div className={`ide-expr-status ${check.ok ? 'ok' : 'err'}`}>
                      {check.ok
                        ? `✓ Valid DSL${check.variables.length ? ` · vars: ${check.variables.join(', ')}` : ''}`
                        : `✕ ${check.error}`}
                    </div>
                  );
                })()}
              </div>
              <div className="config-row two-col">
                <div>
                  <label>Mode</label>
                  <select value={data.mode || 'transform'} onChange={(e) => update({ mode: e.target.value })}>
                    <option value="transform">Transform (assign field)</option>
                    <option value="filter">Filter (drop if falsy)</option>
                  </select>
                </div>
                <div>
                  <label>Output Field</label>
                  <input
                    value={data.outputField || 'value'}
                    disabled={data.mode === 'filter'}
                    onChange={(e) => update({ outputField: e.target.value })}
                  />
                </div>
              </div>
              <div className="config-row" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <input
                  id={`force-ast-${node.id}`}
                  type="checkbox"
                  checked={Boolean(data.forceAst)}
                  onChange={(e) => update({ forceAst: e.target.checked })}
                />
                <label htmlFor={`force-ast-${node.id}`} style={{ margin: 0 }}>Force safe AST interpreter (skip WASM)</label>
              </div>
              <div className="config-note">
                Pure numeric/boolean expressions auto-compile to WebAssembly bytecode (<code>eval</code> + batch linear memory). String rules run on the safe zero-<code>eval</code> AST engine.
              </div>
            </>
          )}
          {data.kind === 'script' && (
            <>
              <div className="config-row">
                <label>Rule Script Body (JS)</label>
                <textarea
                  rows={5}
                  style={{ fontFamily: 'monospace', fontSize: '0.78rem' }}
                  placeholder={'state.count = (state.count || 0) + 1;\nif (event.value <= 75) return false;\nreturn { ...event, alertCount: state.count };'}
                  value={data.code || ''}
                  onChange={(e) => update({ code: e.target.value })}
                />
              </div>
              <div className="config-row two-col">
                <div>
                  <label>Timeout (ms)</label>
                  <input
                    type="number"
                    min="1"
                    max="250"
                    value={data.timeoutMs ?? 15}
                    onChange={(e) => update({ timeoutMs: toNumberOr(e.target.value, 15) })}
                  />
                </div>
                <div>
                  <label>Max Errors (Breaker)</label>
                  <input
                    type="number"
                    min="1"
                    max="1000"
                    value={data.maxErrors ?? 10}
                    onChange={(e) => update({ maxErrors: toNumberOr(e.target.value, 10) })}
                  />
                </div>
              </div>
              <div className="config-note">
                Runs in an isolated <code>node:vm</code> realm with no I/O, timers, or <code>eval</code>. Return <code>false</code>/<code>null</code> to drop, a number to update <code>value</code>, or an object to merge.
              </div>
            </>
          )}
          {data.kind === 'passthrough' && <div className="config-note">Passes events through unchanged.</div>}
        </>
      )}

      {type === 'actionTrigger' && (
        <>
          <div className="config-row two-col">
            <div>
              <label>Action Kind</label>
              <select value={actionKind} onChange={(e) => {
                const kind = e.target.value;
                const patch = { kind, channel: kind };
                if (kind === 'webhook') {
                  patch.target = data.url || data.target || '/api/integrations/mock-webhook';
                  patch.url = patch.target;
                  patch.method = data.method || 'POST';
                }
                if (kind === 'email') { patch.target = data.email || data.target || 'ops@nexusflow.io'; patch.email = patch.target; }
                if (kind === 'sms') { patch.target = data.phone || data.target || '+10000000000'; patch.phone = patch.target; }
                if (kind === 'log') { patch.target = 'server-log'; }
                if (kind === 'alert') { patch.target = 'operator-console'; }
                update(patch);
              }}>
                <option value="sms">SMS (Mock Gateway)</option>
                <option value="webhook">Webhook (HTTP API)</option>
                <option value="email">Email (Mock SMTP)</option>
                <option value="log">Log</option>
                <option value="alert">Console Alert</option>
              </select>
            </div>
            <div>
              <label>Severity</label>
              <select value={data.severity || 'critical'} onChange={(e) => update({ severity: e.target.value })}>
                <option value="critical">Critical</option>
                <option value="warning">Warning</option>
                <option value="info">Info</option>
              </select>
            </div>
          </div>

          <div className="config-row">
            <div className="config-label-row">
              <label>{(actionKind === 'webhook') ? 'Webhook URL' : (actionKind === 'email') ? 'Email Address' : (actionKind === 'log') ? 'Log Target' : (actionKind === 'alert') ? 'Broadcast Hub' : 'Phone / Target'}</label>
              {actionKind === 'webhook' && (
                <button
                  type="button"
                  className="inline-link-btn"
                  onClick={() => update({ target: '/api/integrations/mock-webhook', url: '/api/integrations/mock-webhook' })}
                >
                  Use Mock Sink
                </button>
              )}
            </div>
            <input
              value={data.target || ''}
              onChange={(e) => {
                const v = e.target.value;
                const patch = { target: v };
                if (actionKind === 'webhook') patch.url = v;
                if (actionKind === 'sms') patch.phone = v;
                if (actionKind === 'email') patch.email = v;
                update(patch);
              }}
            />
          </div>

          {actionKind === 'webhook' && (
            <>
              <div className="config-row two-col">
                <div>
                  <label>HTTP Method</label>
                  <select value={data.method || 'POST'} onChange={(e) => update({ method: e.target.value })}>
                    <option value="POST">POST</option>
                    <option value="PUT">PUT</option>
                    <option value="PATCH">PATCH</option>
                  </select>
                </div>
                <div>
                  <label>Retries (5xx)</label>
                  <input
                    type="number"
                    min="0"
                    max="5"
                    value={data.retries ?? 1}
                    onChange={(e) => update({ retries: toNumberOr(e.target.value, 1) })}
                  />
                </div>
              </div>
              <div className="config-row two-col">
                <div>
                  <label>Timeout (ms)</label>
                  <input
                    type="number"
                    min="200"
                    max="30000"
                    value={data.timeoutMs ?? 5000}
                    onChange={(e) => update({ timeoutMs: toNumberOr(e.target.value, 5000) })}
                  />
                </div>
                <div>
                  <label>Cooldown (ms)</label>
                  <input
                    type="number"
                    min="0"
                    value={data.cooldownMs ?? 0}
                    onChange={(e) => update({ cooldownMs: toNumberOr(e.target.value, 0) })}
                  />
                </div>
              </div>
              <div className="config-row">
                <label>HMAC Signing Secret (optional)</label>
                <input
                  type="password"
                  placeholder="Sets X-NexusFlow-Signature header"
                  value={data.secret || ''}
                  onChange={(e) => update({ secret: e.target.value })}
                />
              </div>
              <div className="config-row">
                <label>Custom Headers (JSON)</label>
                <input
                  placeholder='{"Authorization": "Bearer ..."}'
                  value={typeof data.headers === 'string' ? data.headers : (data.headers ? JSON.stringify(data.headers) : '')}
                  onChange={(e) => update({ headers: e.target.value })}
                />
              </div>
            </>
          )}

          {(actionKind === 'sms' || actionKind === 'email') && (
            <div className="config-row">
              <label>Cooldown (ms)</label>
              <input
                type="number"
                min="0"
                value={data.cooldownMs ?? 0}
                onChange={(e) => update({ cooldownMs: toNumberOr(e.target.value, 0) })}
              />
            </div>
          )}

          <div className="config-row">
            <label>Message Template</label>
            <textarea rows={3} value={data.message || ''} onChange={(e) => update({ message: e.target.value })} />
            <div className="config-note">Tokens: <code>{'{deviceId}'}</code>, <code>{'{metric}'}</code>, <code>{'{value}'}</code>, <code>{'{threshold}'}</code></div>
          </div>

          {['webhook', 'sms', 'email'].includes(actionKind) && onTestIntegration && (
            <div className="config-row">
              <button
                type="button"
                className="test-integration-btn"
                onClick={() => onTestIntegration(node)}
                disabled={testBusy}
              >
                {testBusy ? 'Testing...' : `Test ${actionKind.toUpperCase()} Action`}
              </button>
              {testResult && testResult.nodeId === node.id && (
                <div className={`test-integration-status ${testResult.ok ? 'ok' : 'fail'}`}>
                  {testResult.ok
                    ? `Delivered (${testResult.delivery?.httpStatus || testResult.delivery?.messageId || 'ok'}) in ${testResult.delivery?.latencyMs ?? 0}ms`
                    : (testResult.delivery?.error || testResult.error || 'Test failed')}
                </div>
              )}
            </div>
          )}
        </>
      )}
    </div>
  );
}

function CanvasFlowInner() {
  const reactFlowWrapper = useRef(null);
  const [reactFlowInstance, setReactFlowInstance] = useState(null);

  const [nodes, setNodes, onNodesChange] = useNodesState(initialNodes);
  const [edges, setEdges, onEdgesChange] = useEdgesState(initialEdges);
  const [selectedNodeId, setSelectedNodeId] = useState(null);
  const [serialized, setSerialized] = useState('');
  const [compileResult, setCompileResult] = useState(null);
  const [busy, setBusy] = useState(false);
  const [savedGraphs, setSavedGraphs] = useState([]);
  const [graphName, setGraphName] = useState('My Pipeline');
  const [loadedGraphId, setLoadedGraphId] = useState(null);
  const [savedBusy, setSavedBusy] = useState(false);
  const [outputTab, setOutputTab] = useState('output');
  const [serverRuleStatus, setServerRuleStatus] = useState(null);
  const [mobileView, setMobileView] = useState('canvas'); // 'library' | 'canvas' | 'sidebar' | 'dashboard'
  const [workspaceMode, setWorkspaceMode] = useState('canvas'); // 'canvas' | 'dashboard' | 'split'
  const [librarySearch, setLibrarySearch] = useState('');
  const [deliveries, setDeliveries] = useState([]);
  const [mockSms, setMockSms] = useState([]);
  const [mockWebhooks, setMockWebhooks] = useState([]);
  const [integrationsLoading, setIntegrationsLoading] = useState(false);
  const [integrationTestBusy, setIntegrationTestBusy] = useState(false);
  const [integrationTestResult, setIntegrationTestResult] = useState(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);
  const [confirmNewGraph, setConfirmNewGraph] = useState(false);

  // Browser-first Visual IDE state
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [history, setHistory] = useState(() => createHistoryState(50));
  const clipboardRef = useRef(null);
  const importInputRef = useRef(null);
  const [debugTrace, setDebugTrace] = useState(null);
  const [debugStepIndex, setDebugStepIndex] = useState(0);
  const [debugPlaying, setDebugPlaying] = useState(false);
  const [localAlerts, setLocalAlerts] = useState([]);
  const [localRuleArmed, setLocalRuleArmed] = useState(false);
  const [toastMsg, setToastMsg] = useState(null);
  const toastTimerRef = useRef(null);

  // In-browser continuous telemetry simulator state
  const [simRunning, setSimRunning] = useState(false);
  const [simWaveform, setSimWaveform] = useState('sine');
  const [simIntervalMs, setSimIntervalMs] = useState(800);
  const [simBaseline, setSimBaseline] = useState(76);
  const [simAmplitude, setSimAmplitude] = useState(20);
  const [simTicks, setSimTicks] = useState(0);
  const simTickRef = useRef(0);
  const simStateRef = useRef(new Map());

  const filteredLibrary = useMemo(() => {
    const q = librarySearch.trim().toLowerCase();
    if (!q) return NODE_LIBRARY;
    return NODE_LIBRARY.map((group) => {
      const items = group.items.filter(
        (item) =>
          item.label.toLowerCase().includes(q) ||
          (item.desc && item.desc.toLowerCase().includes(q)) ||
          (item.tag && item.tag.toLowerCase().includes(q)) ||
          (item.defaults?.kind && item.defaults.kind.toLowerCase().includes(q))
      );
      return { ...group, items };
    }).filter((group) => group.items.length > 0);
  }, [librarySearch]);

  const { user, token, logout, authFetch } = useAuth();

  const {
    status: liveStatus,
    alerts,
    telemetry,
    telemetrySeries,
    ruleStatus,
    lastError,
    lastAck,
    subscribe,
    ingestTelemetryBatch,
    clearAlerts,
    clearTelemetry,
    sendTelemetry,
    wsUrl,
  } = useRealtime(token);

  const activityStore = useCanvasActivityActions();
  const activityMeta = useCanvasActivityMeta();
  const nodesRef = useRef(nodes);
  const edgesRef = useRef(edges);
  nodesRef.current = nodes;
  edgesRef.current = edges;

  const activeRules = Array.isArray(serverRuleStatus?.rules) ? serverRuleStatus.rules : [];
  const isLocalMode = Boolean(user?.isOffline || !token || liveStatus === 'offline');
  const isActive = activeRules.length > 0 || Boolean(serverRuleStatus?.active) || localRuleArmed;
  const allAlerts = useMemo(
    () => [...localAlerts, ...alerts].slice(0, 120),
    [localAlerts, alerts]
  );
  const liveLabel = liveStatus === 'live'
    ? 'Live'
    : liveStatus === 'reconnecting'
      ? 'Reconnecting'
      : liveStatus === 'connecting'
        ? 'Connecting'
        : isLocalMode
          ? 'Browser Engine'
          : 'Offline';

  const showToast = useCallback((text) => {
    setToastMsg(text);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToastMsg(null), 2400);
  }, []);

  const commitHistory = useCallback(() => {
    const snap = cloneSnapshot(nodesRef.current, edgesRef.current);
    setHistory((h) => pushHistory(h, snap));
  }, []);

  const clearAllAlerts = useCallback(() => {
    setLocalAlerts([]);
    clearAlerts();
    showToast('Cleared alerts');
  }, [clearAlerts, showToast]);

  useEffect(() => {
    activityStore?.setRuleArmed(isActive);
  }, [activityStore, isActive]);

  useEffect(() => () => {
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
  }, []);

  // Sync debugger focus ring onto the active node in the canvas
  useEffect(() => {
    if (!activityStore) return;
    if (outputTab !== 'debug' || !debugTrace?.steps?.length) {
      activityStore.setDebugFocus(null);
      return;
    }
    const step = debugTrace.steps[debugStepIndex];
    if (!step) {
      activityStore.setDebugFocus(null);
      return;
    }
    activityStore.setDebugFocus({
      nodeId: step.nodeId,
      status: step.status,
      stepNumber: step.stepIndex + 1,
    });
    if (step.incomingEdgeId) {
      activityStore.pulseEdge(step.incomingEdgeId, {
        value: step.input?.value ?? null,
        metric: step.input?.metric ?? null,
        unit: step.input?.unit ?? null,
        isAlert: step.status === 'alert',
        ttlMs: 850,
      });
    }
  }, [activityStore, outputTab, debugTrace, debugStepIndex]);

  const nodeTypes = useMemo(
    () => ({
      dataSource: DataSourceNode,
      mathOperation: MathOperationNode,
      actionTrigger: ActionTriggerNode,
      source: DataSourceNode,
      filter: MathOperationNode,
      action: ActionTriggerNode,
    }),
    []
  );

  const edgeTypes = useMemo(
    () => ({
      smoothstep: GlowingFlowEdge,
      default: GlowingFlowEdge,
      glowingFlow: GlowingFlowEdge,
    }),
    []
  );

  const selectedNode = useMemo(() => nodes.find((n) => n.id === selectedNodeId) || null, [nodes, selectedNodeId]);

  const fetchSavedGraphs = useCallback(async () => {
    const localItems = loadLocalGraphs();
    if (user?.isOffline) {
      setSavedGraphs(localItems);
      return;
    }
    try {
      const res = await authFetch('/api/graphs/saved');
      const json = await res.json().catch(() => ({}));
      if (res.ok) {
        const remote = Array.isArray(json.items) ? json.items : [];
        setSavedGraphs([...remote, ...localItems]);
      } else {
        setSavedGraphs(localItems);
      }
    } catch {
      setSavedGraphs(localItems);
    }
  }, [authFetch, user?.isOffline]);

  const refreshActive = useCallback(async () => {
    if (user?.isOffline) return;
    try {
      const res = await authFetch('/api/graphs/active');
      const json = await res.json().catch(() => ({}));
      if (res.ok) setServerRuleStatus(json);
    } catch {
      // Handled via WebSocket status
    }
  }, [authFetch, user?.isOffline]);

  const fetchIntegrations = useCallback(async ({ manual = false } = {}) => {
    if (!token || user?.isOffline) {
      if (manual) showToast('Integration logs are running in local browser mode');
      return;
    }
    setIntegrationsLoading(true);
    try {
      const [delivRes, smsRes, sinkRes] = await Promise.all([
        authFetch('/api/integrations/deliveries?limit=50'),
        authFetch('/api/integrations/sms?limit=50'),
        authFetch('/api/integrations/mock-webhook?limit=50'),
      ]);
      const [delivJson, smsJson, sinkJson] = await Promise.all([
        delivRes.json().catch(() => ({})),
        smsRes.json().catch(() => ({})),
        sinkRes.json().catch(() => ({})),
      ]);
      if (delivRes.ok && Array.isArray(delivJson.items)) setDeliveries(delivJson.items);
      if (smsRes.ok && Array.isArray(smsJson.items)) setMockSms(smsJson.items);
      if (sinkRes.ok && Array.isArray(sinkJson.items)) setMockWebhooks(sinkJson.items);
      if (manual) showToast('Integration logs refreshed');
    } catch {
      if (manual) showToast('Offline — showing local integration logs');
    } finally {
      setIntegrationsLoading(false);
    }
  }, [authFetch, token, user?.isOffline, showToast]);

  const clearMockSms = useCallback(async () => {
    if (!token || user?.isOffline) {
      setMockSms([]);
      showToast('Cleared local mock SMS inbox');
      return;
    }
    try {
      await authFetch('/api/integrations/sms', { method: 'DELETE' });
    } catch {
      // Fall back to clearing local view
    }
    setMockSms([]);
    showToast('Cleared mock SMS inbox');
  }, [authFetch, token, user?.isOffline, showToast]);

  const clearMockWebhooks = useCallback(async () => {
    if (!token || user?.isOffline) {
      setMockWebhooks([]);
      showToast('Cleared local webhook sink');
      return;
    }
    try {
      await authFetch('/api/integrations/mock-webhook', { method: 'DELETE' });
    } catch {
      // Fall back to clearing local view
    }
    setMockWebhooks([]);
    showToast('Cleared webhook sink');
  }, [authFetch, token, user?.isOffline, showToast]);

  const simulateLocalIntegration = useCallback((node) => {
    const d = node.data || {};
    const kind = d.kind || d.channel || 'webhook';
    const now = new Date().toISOString();
    const deliveryId = `local-${Date.now()}`;
    const target = d.target || d.url || d.phone || d.email || (kind === 'sms' ? '+10000000000' : kind === 'email' ? 'ops@nexusflow.local' : '/api/integrations/mock-webhook');
    const message = d.message || `Test alert from ${d.label || node.id}`;
    const latencyMs = Math.max(4, Math.floor(Math.random() * 18) + 6);
    const delivery = {
      deliveryId,
      channel: kind,
      status: 'delivered',
      httpStatus: kind === 'webhook' ? 200 : undefined,
      messageId: kind !== 'webhook' ? `msg-${Date.now().toString(36)}` : undefined,
      method: kind === 'webhook' ? (d.method || 'POST') : undefined,
      target,
      message,
      attempts: 1,
      latencyMs,
      dispatchedAt: now,
    };

    setDeliveries((prev) => [delivery, ...prev].slice(0, 50));

    if (kind === 'sms') {
      setMockSms((prev) => [
        {
          messageId: delivery.messageId,
          to: target,
          from: 'NexusFlow',
          message,
          status: 'delivered',
          segments: Math.max(1, Math.ceil(message.length / 160)),
          sentAt: now,
        },
        ...prev,
      ].slice(0, 50));
    } else if (kind === 'webhook') {
      setMockWebhooks((prev) => [
        {
          receiptId: `rcpt-${Date.now().toString(36)}`,
          deliveryId,
          event: 'test.alert',
          method: d.method || 'POST',
          signaturePresent: Boolean(d.secret),
          signatureValid: d.secret ? true : undefined,
          receivedAt: now,
          body: {
            nodeId: node.id,
            label: d.label || 'Action Trigger',
            severity: d.severity || 'warning',
            message,
            simulated: true,
          },
        },
        ...prev,
      ].slice(0, 50));
    }

    setIntegrationTestResult({ nodeId: node.id, ok: true, delivery, error: null });
    setOutputTab('integrations');
    showToast(`Simulated ${kind.toUpperCase()} delivery (${latencyMs}ms)`);
  }, [showToast]);

  const testIntegrationNode = useCallback(async (node) => {
    if (!node) return;
    setIntegrationTestBusy(true);
    setIntegrationTestResult(null);
    const d = node.data || {};
    const kind = d.kind || d.channel || 'webhook';

    if (isLocalMode) {
      await new Promise((r) => setTimeout(r, 120));
      simulateLocalIntegration(node);
      setIntegrationTestBusy(false);
      return;
    }

    try {
      const res = await authFetch('/api/integrations/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          nodeId: node.id,
          label: d.label || 'Action Trigger',
          kind,
          target: d.target || d.url || d.phone || d.email || '',
          message: d.message || `Test alert from ${d.label || node.id}`,
          severity: d.severity || 'warning',
          method: d.method || 'POST',
          headers: d.headers || null,
          secret: d.secret || null,
          timeoutMs: d.timeoutMs ?? 5000,
          retries: 0,
        }),
      });
      const json = await res.json().catch(() => ({}));
      setIntegrationTestResult({ nodeId: node.id, ok: Boolean(json.ok), delivery: json.delivery || null, error: json.error || null });
      if (json.ok) {
        showToast(`${kind.toUpperCase()} test delivered`);
      }
      await fetchIntegrations();
    } catch {
      simulateLocalIntegration(node);
    } finally {
      setIntegrationTestBusy(false);
    }
  }, [authFetch, fetchIntegrations, isLocalMode, showToast, simulateLocalIntegration]);

  useEffect(() => {
    fetchSavedGraphs();
    refreshActive();
    fetchIntegrations();
  }, [fetchSavedGraphs, refreshActive, fetchIntegrations]);

  useEffect(() => {
    if (typeof subscribe !== 'function') return undefined;
    return subscribe('alert.delivery', () => {
      fetchIntegrations();
    });
  }, [subscribe, fetchIntegrations]);

  useEffect(() => {
    if (typeof subscribe !== 'function' || !activityStore) return undefined;
    const unsubFlow = subscribe('flow.trace', (payload) => {
      if (!payload) return;
      const waves = buildLiveFlowWaves(nodesRef.current, edgesRef.current, payload);
      activityStore.playWaves(waves);
    });
    const unsubAlert = subscribe('alert', (alertPayload) => {
      if (!alertPayload?.nodeId) return;
      activityStore.pulseNode(alertPayload.nodeId, {
        status: 'alert',
        severity: alertPayload.severity || 'critical',
        value: alertPayload.payload?.value ?? null,
        metric: alertPayload.payload?.metric ?? null,
        unit: alertPayload.payload?.unit ?? null,
      });
    });
    const unsubTelemetry = subscribe('telemetry', (payload) => {
      if (payload?.transport !== 'demo-stream' || !Array.isArray(payload.points)) return;
      const localResult = evaluateLocalFlow(nodesRef.current, edgesRef.current, payload.points);
      const waves = buildTraceWaves(nodesRef.current, edgesRef.current, localResult, { stepDelayMs: 90 });
      activityStore.playWaves(waves);
    });
    return () => {
      unsubFlow();
      unsubAlert();
      unsubTelemetry();
    };
  }, [subscribe, activityStore]);

  useEffect(() => {
    if (ruleStatus) setServerRuleStatus(ruleStatus);
  }, [ruleStatus]);

  useEffect(() => {
    if (lastAck) {
      setCompileResult({ ok: true, status: 200, path: 'ws:/ws (telemetry.ack)', result: lastAck });
    }
  }, [lastAck]);

  const request = async (path, options = {}) => {
    const res = await authFetch(path, options);
    const json = await res.json().catch(() => ({}));
    return { res, json };
  };

  const onConnect = useCallback(
    (params) => {
      commitHistory();
      setEdges((eds) => addEdge({ ...params, type: 'smoothstep' }, eds));
    },
    [commitHistory, setEdges]
  );

  const onNodeClick = useCallback((_evt, node) => setSelectedNodeId(node.id), []);
  const onPaneClick = useCallback(() => setSelectedNodeId(null), []);

  const addNode = useCallback(
    (type, defaults, positionOverride = null) => {
      commitHistory();
      let position = positionOverride;
      if (!position && reactFlowInstance?.screenToFlowPosition && reactFlowWrapper.current) {
        const rect = reactFlowWrapper.current.getBoundingClientRect();
        const jitter = () => (Math.random() - 0.5) * 90;
        position = reactFlowInstance.screenToFlowPosition({
          x: rect.left + rect.width * 0.45 + jitter(),
          y: rect.top + rect.height * 0.45 + jitter(),
        });
      }
      if (!position) {
        position = { x: 140 + Math.random() * 280, y: 100 + Math.random() * 200 };
      }
      const newNode = createCanvasNode(type, defaults, position, nodesRef.current);
      setNodes((nds) => nds.concat(newNode));
      setSelectedNodeId(newNode.id);
      showToast(`Added ${defaults?.label || type}`);
      return newNode;
    },
    [commitHistory, reactFlowInstance, setNodes, showToast]
  );

  const onDragStart = (event, nodeType, defaults) => {
    event.dataTransfer.setData('application/reactflow/type', nodeType);
    event.dataTransfer.setData('application/reactflow/defaults', JSON.stringify(defaults));
    event.dataTransfer.effectAllowed = 'move';
  };

  const onDragOver = useCallback((event) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const onDrop = useCallback(
    (event) => {
      event.preventDefault();

      const type = event.dataTransfer.getData('application/reactflow/type');
      if (!type) return;

      let defaults = {};
      try {
        const raw = event.dataTransfer.getData('application/reactflow/defaults');
        if (raw) defaults = JSON.parse(raw);
      } catch {
        defaults = {};
      }

      const bounds = reactFlowWrapper.current?.getBoundingClientRect();
      const position = calculateDropPosition(event, bounds, reactFlowInstance);
      addNode(type, defaults, position);
    },
    [addNode, reactFlowInstance]
  );

  const updateNodeData = useCallback(
    (id, data) => {
      setNodes((nds) => nds.map((n) => (n.id === id ? { ...n, data } : n)));
    },
    [setNodes]
  );

  const getSelectedIds = useCallback(() => {
    const multi = nodesRef.current.filter((n) => n.selected).map((n) => n.id);
    if (multi.length > 0) return multi;
    return selectedNodeId ? [selectedNodeId] : [];
  }, [selectedNodeId]);

  const deleteSelected = useCallback(() => {
    const ids = new Set(getSelectedIds());
    if (ids.size === 0) return;
    commitHistory();
    setNodes((nds) => nds.filter((n) => !ids.has(n.id)));
    setEdges((eds) => eds.filter((e) => !ids.has(e.source) && !ids.has(e.target)));
    setSelectedNodeId(null);
    showToast(`Deleted ${ids.size} node${ids.size === 1 ? '' : 's'}`);
  }, [commitHistory, getSelectedIds, setEdges, setNodes, showToast]);

  const handleUndo = useCallback(() => {
    const current = cloneSnapshot(nodesRef.current, edgesRef.current);
    const result = undoHistory(history, current);
    if (!result) return;
    setHistory(result.history);
    setNodes(result.snapshot.nodes);
    setEdges(result.snapshot.edges);
    setSelectedNodeId(null);
    showToast('Undo');
  }, [history, setEdges, setNodes, showToast]);

  const handleRedo = useCallback(() => {
    const current = cloneSnapshot(nodesRef.current, edgesRef.current);
    const result = redoHistory(history, current);
    if (!result) return;
    setHistory(result.history);
    setNodes(result.snapshot.nodes);
    setEdges(result.snapshot.edges);
    setSelectedNodeId(null);
    showToast('Redo');
  }, [history, setEdges, setNodes, showToast]);

  const handleCopy = useCallback(() => {
    const ids = getSelectedIds();
    if (ids.length === 0) return;
    const idSet = new Set(ids);
    clipboardRef.current = {
      nodes: nodesRef.current.filter((n) => idSet.has(n.id)).map((n) => JSON.parse(JSON.stringify(n))),
      edges: edgesRef.current.filter((e) => idSet.has(e.source) && idSet.has(e.target)).map((e) => JSON.parse(JSON.stringify(e))),
    };
    showToast(`Copied ${ids.length} node${ids.length === 1 ? '' : 's'}`);
  }, [getSelectedIds, showToast]);

  const handlePaste = useCallback(() => {
    const clip = clipboardRef.current;
    if (!clip || !clip.nodes?.length) return;
    const clipIds = clip.nodes.map((n) => n.id);
    const mergedNodes = [...nodesRef.current];
    const existingIds = new Set(mergedNodes.map((n) => n.id));
    const freshSourceNodes = clip.nodes.filter((n) => !existingIds.has(n.id));
    const dup = duplicateSelection(
      [...mergedNodes, ...freshSourceNodes],
      [...edgesRef.current, ...clip.edges],
      clipIds,
      { x: 56, y: 56 }
    );
    if (!dup.nodes.length) return;
    commitHistory();
    setNodes((nds) => nds.map((n) => ({ ...n, selected: false })).concat(dup.nodes.map((n) => ({ ...n, selected: true }))));
    setEdges((eds) => eds.concat(dup.edges));
    setSelectedNodeId(dup.nodes[0].id);
    showToast(`Pasted ${dup.nodes.length} node${dup.nodes.length === 1 ? '' : 's'}`);
  }, [commitHistory, setEdges, setNodes, showToast]);

  const handleDuplicate = useCallback(() => {
    const ids = getSelectedIds();
    if (ids.length === 0) return;
    const dup = duplicateSelection(nodesRef.current, edgesRef.current, ids, { x: 48, y: 48 });
    if (!dup.nodes.length) return;
    commitHistory();
    setNodes((nds) => nds.map((n) => ({ ...n, selected: false })).concat(dup.nodes.map((n) => ({ ...n, selected: true }))));
    setEdges((eds) => eds.concat(dup.edges));
    setSelectedNodeId(dup.nodes[0].id);
    showToast(`Duplicated ${dup.nodes.length} node${dup.nodes.length === 1 ? '' : 's'}`);
  }, [commitHistory, getSelectedIds, setEdges, setNodes, showToast]);

  const runAutoLayout = useCallback(
    (direction = 'LR') => {
      if (nodesRef.current.length === 0) return;
      commitHistory();
      const laid = autoLayoutGraph(nodesRef.current, edgesRef.current, { direction });
      setNodes(laid);
      requestAnimationFrame(() => reactFlowInstance?.fitView?.({ padding: 0.2, duration: 280 }));
      showToast(`Auto-laid out (${direction})`);
    },
    [commitHistory, reactFlowInstance, setNodes, showToast]
  );

  const onNodesDelete = useCallback(
    (deletedNodes) => {
      if (deletedNodes.some((n) => n.id === selectedNodeId)) {
        setSelectedNodeId(null);
      }
    },
    [selectedNodeId]
  );

  const loadTemplate = useCallback((templateKey) => {
    const template = PRESET_TEMPLATES[templateKey];
    if (!template) return;
    commitHistory();
    activityStore?.clear({ resetCounts: true });
    simStateRef.current = new Map();
    setNodes(template.nodes);
    setEdges(template.edges);
    setGraphName(template.name);
    setSelectedNodeId(null);
    setLoadedGraphId(null);
    setCompileResult(null);
    setDebugTrace(null);
    setDebugStepIndex(0);
    setDebugPlaying(false);
    setOutputTab('output');
    requestAnimationFrame(() => reactFlowInstance?.fitView?.({ padding: 0.2, duration: 280 }));
    showToast(`Loaded "${template.name}"`);
  }, [activityStore, commitHistory, reactFlowInstance, setEdges, setNodes, showToast]);

  const newGraph = useCallback(() => {
    if (nodesRef.current.length > 0 && !confirmNewGraph) {
      setConfirmNewGraph(true);
      return;
    }
    setConfirmNewGraph(false);
    commitHistory();
    activityStore?.clear({ resetCounts: true });
    simStateRef.current = new Map();
    setNodes([]);
    setEdges([]);
    setSelectedNodeId(null);
    setLoadedGraphId(null);
    setGraphName('My Pipeline');
    setCompileResult(null);
    setDebugTrace(null);
    setDebugPlaying(false);
    setOutputTab('output');
    showToast('Started a new empty graph');
  }, [activityStore, commitHistory, confirmNewGraph, setEdges, setNodes, showToast]);

  const buildGraph = useCallback(() =>
    serializeGraph(nodesRef.current, edgesRef.current, {
      ...(graphName.trim() ? { name: graphName.trim() } : {}),
      ...(reactFlowInstance?.getViewport ? { viewport: reactFlowInstance.getViewport() } : {}),
    }),
  [graphName, reactFlowInstance]);

  const serializeGraphAction = useCallback(() => {
    setCompileResult(null);
    setSerialized(JSON.stringify(buildGraph(), null, 2));
    setOutputTab('output');
  }, [buildGraph]);

  const exportGraphJson = useCallback(() => {
    const data = buildGraph();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    const slug = (graphName.trim() || 'nexusflow-graph').toLowerCase().replace(/[^a-z0-9-_]+/g, '-');
    a.href = url;
    a.download = `${slug}.nexusflow.json`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast(`Exported ${slug}.nexusflow.json`);
  }, [buildGraph, graphName, showToast]);

  const triggerImportJson = useCallback(() => {
    importInputRef.current?.click();
  }, []);

  const handleImportFile = useCallback(async (event) => {
    const file = event.target.files?.[0];
    event.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const imported = parseImportedGraph(text);
      commitHistory();
      activityStore?.clear({ resetCounts: true });
      simStateRef.current = new Map();
      setNodes(imported.nodes);
      setEdges(imported.edges);
      setGraphName(imported.name);
      setLoadedGraphId(null);
      setSelectedNodeId(null);
      setDebugTrace(null);
      setCompileResult({
        ok: true,
        status: 200,
        path: `import:${file.name}`,
        result: { imported: imported.name, nodeCount: imported.nodes.length, edgeCount: imported.edges.length },
      });
      setOutputTab('output');
      requestAnimationFrame(() => reactFlowInstance?.fitView?.({ padding: 0.2, duration: 280 }));
      showToast(`Imported ${imported.name}`);
    } catch (err) {
      setCompileResult({
        ok: false,
        status: 0,
        path: `import:${file.name}`,
        result: { error: 'Import failed', detail: err.message },
      });
      setOutputTab('output');
    }
  }, [activityStore, commitHistory, reactFlowInstance, setEdges, setNodes, showToast]);

  const clearSerialized = () => {
    setSerialized('');
    showToast('Cleared output');
  };
  const clearCompileResult = () => {
    setCompileResult(null);
    showToast('Cleared result');
  };

  const callCompiler = async (path, body) => {
    setBusy(true);
    setCompileResult(null);
    setOutputTab('output');
    try {
      const { res, json } = await request(path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      setCompileResult({ ok: res.ok, status: res.status, path, result: json });
    } catch (error) {
      setCompileResult({ ok: false, status: 0, path, result: { error: 'Request failed', detail: error.message, apiBase: API_BASE } });
    } finally {
      setBusy(false);
    }
  };

  const validateGraph = useCallback(() => {
    if (isLocalMode) {
      const result = validateGraphLocal(nodesRef.current, edgesRef.current);
      setCompileResult({ ok: result.valid, status: result.valid ? 200 : 422, path: 'browser-validator', result });
      setOutputTab('output');
      showToast(result.valid ? 'Graph is valid' : `${result.errors.length} validation error(s)`);
      return;
    }
    callCompiler('/api/graphs/validate', { graph: buildGraph() });
  }, [buildGraph, isLocalMode, showToast]); // eslint-disable-line react-hooks/exhaustive-deps

  const compileGraph = useCallback(() => {
    if (isLocalMode) {
      const result = compileGraphLocal(nodesRef.current, edgesRef.current);
      setCompileResult({ ok: result.ok, status: result.ok ? 200 : 422, path: 'browser-compiler', result });
      setOutputTab('output');
      showToast(result.ok ? `Compiled ${result.stages.length} stage(s)` : 'Compilation failed');
      return;
    }
    callCompiler('/api/graphs/compile', { graph: buildGraph() });
  }, [buildGraph, isLocalMode, showToast]); // eslint-disable-line react-hooks/exhaustive-deps

  const runDebugTrace = useCallback(() => {
    const source = nodesRef.current.find((n) => n.type === 'dataSource');
    const deviceId = String(source?.data?.deviceId || 'turbine-01');
    const metric = String(source?.data?.metric || 'temperature');
    const unit = String(source?.data?.unit || 'C');
    const events = [
      { deviceId, metric, value: Math.round(simBaseline - simAmplitude * 0.4), unit },
      { deviceId, metric, value: Math.round(simBaseline + simAmplitude * 0.4), unit },
      { deviceId, metric, value: Math.round(simBaseline + simAmplitude * 0.95), unit },
    ];
    const localSim = evaluateGraphWithTrace(nodesRef.current, edgesRef.current, events);
    setDebugTrace(localSim);
    setDebugStepIndex(0);
    setDebugPlaying(false);
    setOutputTab('debug');
    if (activityStore) {
      activityStore.playWaves(buildTraceWaves(nodesRef.current, edgesRef.current, localSim, { stepDelayMs: 150 }));
    }
    showToast(`Captured ${localSim.steps.length} debug step(s)`);
  }, [activityStore, simAmplitude, simBaseline, showToast]);

  const simulateGraph = useCallback(async () => {
    const graph = buildGraph();
    const source = nodesRef.current.find((n) => n.type === 'dataSource');
    const deviceId = String(source?.data?.deviceId || 'turbine-01');
    const metric = String(source?.data?.metric || 'temperature');
    const unit = String(source?.data?.unit || 'C');
    const events = [
      { deviceId, metric, value: 78, unit },
      { deviceId, metric, value: 82, unit },
      { deviceId, metric, value: 94, unit },
    ];

    if (isLocalMode) {
      const localSim = evaluateGraphWithTrace(nodesRef.current, edgesRef.current, events);
      setDebugTrace(localSim);
      setDebugStepIndex(0);
      setDebugPlaying(false);
      if (localSim.actions.length > 0) {
        setLocalAlerts((prev) => [...localSim.actions.slice().reverse(), ...prev].slice(0, 80));
      }
      if (activityStore) {
        activityStore.playWaves(buildTraceWaves(nodesRef.current, edgesRef.current, localSim, { stepDelayMs: 170 }));
      }
      setCompileResult({
        ok: true,
        status: 200,
        path: 'browser-simulator',
        result: {
          summary: `${localSim.steps.length} hops · ${localSim.actions.length} alert(s) triggered`,
          nodeMetrics: localSim.nodeMetrics,
          actions: localSim.actions,
        },
      });
      setOutputTab('debug');
      showToast(`Simulated ${events.length} events → ${localSim.actions.length} alert(s)`);
      return;
    }

    setBusy(true);
    setCompileResult(null);
    setOutputTab('output');
    try {
      const { res, json } = await request('/api/graphs/simulate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ graph, events }),
      });
      setCompileResult({ ok: res.ok, status: res.status, path: '/api/graphs/simulate', result: json });
      if (res.ok && json.ok && activityStore) {
        const waves = buildTraceWaves(nodesRef.current, edgesRef.current, json, { stepDelayMs: 170 });
        activityStore.playWaves(waves);
      }
    } catch {
      const localSim = evaluateGraphWithTrace(nodesRef.current, edgesRef.current, events);
      setDebugTrace(localSim);
      setDebugStepIndex(0);
      if (activityStore) {
        const waves = buildTraceWaves(nodesRef.current, edgesRef.current, localSim, { stepDelayMs: 170 });
        activityStore.playWaves(waves);
      }
      setCompileResult({
        ok: true,
        status: 0,
        path: 'browser-simulator (offline fallback)',
        result: {
          summary: `${localSim.steps.length} hops · ${localSim.actions.length} alert(s)`,
          actions: localSim.actions,
          nodeMetrics: localSim.nodeMetrics,
        },
      });
    } finally {
      setBusy(false);
    }
  }, [activityStore, buildGraph, isLocalMode, showToast]); // eslint-disable-line react-hooks/exhaustive-deps

  const emitSyntheticEvent = useCallback(() => {
    const source = nodesRef.current.find((n) => n.type === 'dataSource');
    const pt = generateSyntheticPoint(
      {
        deviceId: String(source?.data?.deviceId || 'turbine-01'),
        metric: String(source?.data?.metric || 'temperature'),
        unit: String(source?.data?.unit || 'C'),
        waveform: simWaveform,
        baseline: simBaseline,
        amplitude: simAmplitude,
      },
      simTickRef.current
    );
    simTickRef.current += 1;
    setSimTicks(simTickRef.current);

    if (typeof ingestTelemetryBatch === 'function') {
      ingestTelemetryBatch([pt], { transport: 'demo-stream' });
    }
    const localSim = evaluateGraphWithTrace(nodesRef.current, edgesRef.current, [pt], simStateRef.current);
    if (localSim.actions.length > 0) {
      setLocalAlerts((prev) => [...localSim.actions.slice().reverse(), ...prev].slice(0, 80));
    }
    if (activityStore) {
      activityStore.playWaves(buildTraceWaves(nodesRef.current, edgesRef.current, localSim, { stepDelayMs: 90 }));
    }
  }, [activityStore, ingestTelemetryBatch, simAmplitude, simBaseline, simWaveform]);

  useEffect(() => {
    if (!simRunning) return undefined;
    const timer = setInterval(emitSyntheticEvent, Math.max(250, simIntervalMs));
    return () => clearInterval(timer);
  }, [simRunning, simIntervalMs, emitSyntheticEvent]);

  const toggleLiveSim = useCallback(() => {
    setSimRunning((prev) => {
      const next = !prev;
      if (next) {
        setLocalRuleArmed(true);
        showToast('Live browser simulation started');
      } else {
        showToast('Live simulation paused');
      }
      return next;
    });
  }, [showToast]);

  const activateGraph = async () => {
    const graph = buildGraph();
    if (graph.nodes.length === 0) {
      setCompileResult({ ok: false, status: 0, path: 'browser-runtime', result: { error: 'Add at least one node before activating' } });
      setOutputTab('output');
      return;
    }

    if (isLocalMode) {
      const compiled = compileGraphLocal(nodesRef.current, edgesRef.current);
      setLocalRuleArmed(compiled.ok);
      setCompileResult({
        ok: compiled.ok,
        status: compiled.ok ? 200 : 422,
        path: 'browser-runtime (armed)',
        result: { ...compiled, armedLocally: compiled.ok },
      });
      setOutputTab('output');
      if (compiled.ok) showToast('Pipeline armed in browser engine');
      return;
    }

    setBusy(true);
    setCompileResult(null);
    setOutputTab('output');
    try {
      const { res, json } = await request('/api/graphs/compile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          graph,
          activate: true,
          graphId: loadedGraphId || undefined,
          name: graphName.trim() || 'Ad-hoc rule',
        }),
      });
      setCompileResult({ ok: res.ok, status: res.status, path: '/api/graphs/compile (activate)', result: json });
      await refreshActive();
    } catch {
      const compiled = compileGraphLocal(nodesRef.current, edgesRef.current);
      setLocalRuleArmed(compiled.ok);
      setCompileResult({
        ok: compiled.ok,
        status: 0,
        path: 'browser-runtime (offline fallback)',
        result: { ...compiled, armedLocally: compiled.ok },
      });
    } finally {
      setBusy(false);
    }
  };

  const deactivateGraph = async (runtimeId = null) => {
    if (isLocalMode || runtimeId === 'local') {
      setLocalRuleArmed(false);
      setSimRunning(false);
      setCompileResult({ ok: true, status: 200, path: 'browser-runtime', result: { stopped: true } });
      showToast('Browser pipeline stopped');
      return;
    }
    setBusy(true);
    setOutputTab('output');
    try {
      const { res, json } = await request('/api/graphs/deactivate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(runtimeId ? { runtimeId } : { all: true }),
      });
      setCompileResult({ ok: res.ok, status: res.status, path: '/api/graphs/deactivate', result: json });
      setLocalRuleArmed(false);
      await refreshActive();
    } catch (error) {
      setCompileResult({ ok: false, status: 0, path: '/api/graphs/deactivate', result: { error: 'Request failed', detail: error.message, apiBase: API_BASE } });
    } finally {
      setBusy(false);
    }
  };

  const activateSavedGraph = async (id) => {
    if (String(id).startsWith('local-')) {
      await loadGraph(id);
      setLocalRuleArmed(true);
      showToast('Loaded & armed local pipeline');
      return;
    }
    setSavedBusy(true);
    setOutputTab('output');
    try {
      const { res, json } = await request(`/api/graphs/saved/${id}/activate`, { method: 'POST' });
      setCompileResult({ ok: res.ok, status: res.status, path: `/api/graphs/saved/${id}/activate`, result: json });
      await refreshActive();
    } catch (error) {
      setCompileResult({ ok: false, status: 0, path: `/api/graphs/saved/${id}/activate`, result: { error: 'Request failed', detail: error.message, apiBase: API_BASE } });
    } finally {
      setSavedBusy(false);
    }
  };

  const buildTestTelemetryPoints = () => {
    const source = nodesRef.current.find((n) => n.type === 'dataSource');
    const deviceId = String(source?.data?.deviceId || 'turbine-01');
    const metric = String(source?.data?.metric || 'temperature');
    const unit = String(source?.data?.unit || 'C');
    const values = [72, 78, 82, 85, 90, 95, 99];
    const now = Date.now();
    return values.map((value, index) => ({
      deviceId,
      metric,
      value,
      unit,
      timestamp: new Date(now - (values.length - index) * 1000).toISOString(),
      source: 'canvas-test',
    }));
  };

  const sendTestTelemetry = async () => {
    const points = buildTestTelemetryPoints();

    if (isLocalMode) {
      if (typeof ingestTelemetryBatch === 'function') {
        ingestTelemetryBatch(points, { transport: 'demo-stream' });
      }
      const localSim = evaluateGraphWithTrace(nodesRef.current, edgesRef.current, points);
      setDebugTrace(localSim);
      setDebugStepIndex(0);
      if (localSim.actions.length > 0) {
        setLocalAlerts((prev) => [...localSim.actions.slice().reverse(), ...prev].slice(0, 80));
      }
      if (activityStore) {
        activityStore.playWaves(buildTraceWaves(nodesRef.current, edgesRef.current, localSim, { stepDelayMs: 130 }));
      }
      setCompileResult({
        ok: true,
        status: 200,
        path: 'browser-telemetry',
        result: { pushed: points.length, actionsTriggered: localSim.actions.length },
      });
      setOutputTab('telemetry');
      showToast(`Pushed ${points.length} local events (${localSim.actions.length} alerts)`);
      return;
    }

    setBusy(true);
    setOutputTab('telemetry');
    try {
      const { res, json } = await request('/api/telemetry/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(points),
      });
      setCompileResult({ ok: res.ok, status: res.status, path: '/api/telemetry/ingest', result: json });
      if (res.ok && json.activeRules > 0 && liveStatus !== 'live' && activityStore) {
        const localSim = evaluateLocalFlow(nodesRef.current, edgesRef.current, points);
        activityStore.playWaves(buildTraceWaves(nodesRef.current, edgesRef.current, localSim, { stepDelayMs: 130 }));
      }
    } catch (error) {
      setCompileResult({ ok: false, status: 0, path: '/api/telemetry/ingest', result: { error: 'Request failed', detail: error.message, apiBase: API_BASE } });
    } finally {
      setBusy(false);
    }
  };

  const sendWsTestTelemetry = () => {
    const points = buildTestTelemetryPoints().map((point) => ({ ...point, source: 'canvas-ws' }));
    setOutputTab('telemetry');
    const sent = sendTelemetry(points);
    if (!sent) {
      setCompileResult({
        ok: false,
        status: 0,
        path: 'ws:/ws (telemetry)',
        result: { error: 'WebSocket is not connected. Use "Live Sim" or "Push Test Telemetry" in Browser Engine mode.' },
      });
      setOutputTab('output');
      showToast('WebSocket offline — use Live Sim or Push HTTP Batch');
    } else {
      showToast(`Sent ${points.length} telemetry points via WS`);
    }
  };

  const saveGraph = async () => {
    const name = graphName.trim();
    if (!name) {
      setCompileResult({ ok: false, status: 0, path: 'local-storage', result: { error: 'Enter a graph name first' } });
      setOutputTab('output');
      return;
    }

    if (isLocalMode || (loadedGraphId && String(loadedGraphId).startsWith('local-'))) {
      const item = saveLocalGraph({ id: loadedGraphId, name, graph: buildGraph() });
      setLoadedGraphId(item._id);
      setCompileResult({ ok: true, status: 200, path: 'localStorage', result: { saved: item.name, id: item._id, localOnly: true } });
      setOutputTab('output');
      await fetchSavedGraphs();
      showToast(`Saved "${item.name}" locally`);
      return;
    }

    setSavedBusy(true);
    const path = loadedGraphId ? `/api/graphs/saved/${loadedGraphId}` : '/api/graphs/saved';
    try {
      const { res, json } = await request(path, {
        method: loadedGraphId ? 'PUT' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, graph: buildGraph() }),
      });
      setCompileResult({ ok: res.ok, status: res.status, path, result: json });
      setOutputTab('output');
      if (res.ok && json.item?._id) setLoadedGraphId(String(json.item._id));
      await fetchSavedGraphs();
    } catch {
      const item = saveLocalGraph({ id: loadedGraphId, name, graph: buildGraph() });
      setLoadedGraphId(item._id);
      setCompileResult({ ok: true, status: 0, path: 'localStorage (fallback)', result: { saved: item.name, id: item._id, localOnly: true } });
      await fetchSavedGraphs();
      showToast(`Saved "${item.name}" locally`);
    } finally {
      setSavedBusy(false);
    }
  };

  const loadGraph = async (id) => {
    if (String(id).startsWith('local-')) {
      const item = loadLocalGraphs().find((g) => String(g._id) === String(id));
      if (!item?.graph) return;
      commitHistory();
      activityStore?.clear({ resetCounts: true });
      simStateRef.current = new Map();
      setNodes(item.graph.nodes || []);
      setEdges(item.graph.edges || []);
      if (item.graph.viewport && reactFlowInstance?.setViewport) {
        reactFlowInstance.setViewport(item.graph.viewport);
      }
      setSelectedNodeId(null);
      setLoadedGraphId(String(item._id));
      setGraphName(item.name || 'Local Pipeline');
      setCompileResult({
        ok: true,
        status: 200,
        path: 'localStorage',
        result: { loaded: item.name, nodeCount: (item.graph.nodes || []).length, edgeCount: (item.graph.edges || []).length },
      });
      setOutputTab('output');
      showToast(`Loaded "${item.name}"`);
      return;
    }

    setSavedBusy(true);
    try {
      const { res, json } = await request(`/api/graphs/saved/${id}`);
      const item = json.item;
      if (!res.ok || !item?.graph) {
        setCompileResult({ ok: false, status: res.status, path: `/api/graphs/saved/${id}`, result: json });
        setOutputTab('output');
        return;
      }

      const nextNodes = (Array.isArray(item.graph.nodes) ? item.graph.nodes : []).map((node, index) => ({
        id: String(node.id || `node-${index}`),
        type: node.type,
        position: node.position || { x: 0, y: 0 },
        data: node.data || {},
      }));
      const nextEdges = (Array.isArray(item.graph.edges) ? item.graph.edges : []).map((edge, index) => ({
        id: String(edge.id || `edge-${index}`),
        source: String(edge.source),
        target: String(edge.target),
        sourceHandle: edge.sourceHandle ?? null,
        targetHandle: edge.targetHandle ?? null,
        type: edge.type || 'smoothstep',
        ...(edge.animated !== undefined ? { animated: Boolean(edge.animated) } : {}),
        ...(edge.data && typeof edge.data === 'object' ? { data: edge.data } : {}),
      }));

      commitHistory();
      activityStore?.clear({ resetCounts: true });
      setNodes(nextNodes);
      setEdges(nextEdges);
      if (item.graph.viewport && reactFlowInstance?.setViewport) {
        reactFlowInstance.setViewport(item.graph.viewport);
      }
      setSelectedNodeId(null);
      setLoadedGraphId(String(item._id));
      if (item.name) setGraphName(item.name);
      setCompileResult({
        ok: true,
        status: res.status,
        path: `/api/graphs/saved/${id}`,
        result: { loaded: item.name, nodeCount: nextNodes.length, edgeCount: nextEdges.length },
      });
      setOutputTab('output');
    } catch (error) {
      setCompileResult({ ok: false, status: 0, path: `/api/graphs/saved/${id}`, result: { error: 'Request failed', detail: error.message, apiBase: API_BASE } });
    } finally {
      setSavedBusy(false);
    }
  };

  const deleteGraph = async (id) => {
    setConfirmDeleteId(null);
    if (String(id).startsWith('local-')) {
      deleteLocalGraph(id);
      if (loadedGraphId === id) setLoadedGraphId(null);
      await fetchSavedGraphs();
      showToast('Deleted local graph');
      return;
    }
    setSavedBusy(true);
    try {
      const { res, json } = await request(`/api/graphs/saved/${id}`, { method: 'DELETE' });
      setCompileResult({ ok: res.ok, status: res.status, path: `/api/graphs/saved/${id}`, result: json });
      setOutputTab('output');
      if (res.ok && loadedGraphId === id) setLoadedGraphId(null);
      await fetchSavedGraphs();
      await refreshActive();
      if (res.ok) showToast('Deleted saved graph');
    } catch (error) {
      setCompileResult({ ok: false, status: 0, path: `/api/graphs/saved/${id}`, result: { error: 'Request failed', detail: error.message, apiBase: API_BASE } });
      showToast('Failed to delete graph');
    } finally {
      setSavedBusy(false);
    }
  };

  // Global IDE keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e) => {
      const mod = e.ctrlKey || e.metaKey;
      const tag = (e.target?.tagName || '').toLowerCase();
      const isEditing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;

      if (mod && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((open) => !open);
        return;
      }

      if (isEditing) return;

      if (mod && e.key.toLowerCase() === 'z' && !e.shiftKey) {
        e.preventDefault();
        handleUndo();
      } else if (mod && ((e.key.toLowerCase() === 'z' && e.shiftKey) || e.key.toLowerCase() === 'y')) {
        e.preventDefault();
        handleRedo();
      } else if (mod && e.key.toLowerCase() === 'c') {
        if (getSelectedIds().length > 0) {
          e.preventDefault();
          handleCopy();
        }
      } else if (mod && e.key.toLowerCase() === 'v') {
        if (clipboardRef.current?.nodes?.length) {
          e.preventDefault();
          handlePaste();
        }
      } else if (mod && e.key.toLowerCase() === 'd') {
        if (getSelectedIds().length > 0) {
          e.preventDefault();
          handleDuplicate();
        }
      } else if (mod && e.key.toLowerCase() === 'l') {
        e.preventDefault();
        runAutoLayout('LR');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [getSelectedIds, handleCopy, handleDuplicate, handlePaste, handleRedo, handleUndo, runAutoLayout]);

  const commandPaletteItems = useMemo(() => {
    const items = [
      { id: 'cmd-sim', category: 'Run & Debug', icon: '▶', label: 'Simulate & Open Step Debugger', desc: 'Execute graph locally with Input→Output snapshots', shortcut: '', run: simulateGraph },
      { id: 'cmd-live-sim', category: 'Run & Debug', icon: '📡', label: simRunning ? 'Stop Live Browser Simulator' : 'Start Live Browser Simulator', desc: 'Stream synthetic waveforms directly into the canvas', run: toggleLiveSim },
      { id: 'cmd-validate', category: 'Run & Debug', icon: '✓', label: 'Validate Graph', desc: 'Run Kahn cycle detection & DSL checks', run: validateGraph },
      { id: 'cmd-compile', category: 'Run & Debug', icon: '⚙', label: 'Compile Graph Plan', desc: 'Analyze topological stages and execution engines', run: compileGraph },
      { id: 'cmd-layout-lr', category: 'Canvas IDE', icon: '⊞', label: 'Auto-Layout (Left → Right)', desc: 'Arrange nodes into clean topological layers', shortcut: 'Ctrl+L', run: () => runAutoLayout('LR') },
      { id: 'cmd-layout-tb', category: 'Canvas IDE', icon: '⊟', label: 'Auto-Layout (Top → Bottom)', desc: 'Vertical layered DAG arrangement', run: () => runAutoLayout('TB') },
      { id: 'cmd-fit', category: 'Canvas IDE', icon: '⛶', label: 'Fit View', desc: 'Center and zoom canvas to show all nodes', run: () => reactFlowInstance?.fitView?.({ padding: 0.2, duration: 250 }) },
      { id: 'cmd-undo', category: 'Canvas IDE', icon: '↩', label: 'Undo', shortcut: 'Ctrl+Z', run: handleUndo },
      { id: 'cmd-redo', category: 'Canvas IDE', icon: '↪', label: 'Redo', shortcut: 'Ctrl+Shift+Z', run: handleRedo },
      { id: 'cmd-dup', category: 'Canvas IDE', icon: '⧉', label: 'Duplicate Selected Node(s)', shortcut: 'Ctrl+D', run: handleDuplicate },
      { id: 'cmd-export', category: 'File', icon: '⤓', label: 'Export Graph as JSON', desc: 'Download .nexusflow.json', run: exportGraphJson },
      { id: 'cmd-import', category: 'File', icon: '⤒', label: 'Import Graph from JSON', desc: 'Load a saved .json pipeline file', run: triggerImportJson },
      { id: 'cmd-new', category: 'File', icon: '✦', label: 'New Blank Canvas', run: newGraph },
      { id: 'cmd-fx', category: 'View', icon: '✨', label: activityMeta.fxEnabled ? 'Pause Flow Glow FX' : 'Enable Flow Glow FX', run: () => activityStore?.setFxEnabled(!activityMeta.fxEnabled) },
      { id: 'cmd-view-canvas', category: 'View', icon: '🧩', label: 'Switch to Rule Canvas', run: () => setWorkspaceMode('canvas') },
      { id: 'cmd-view-dash', category: 'View', icon: '📈', label: 'Switch to Live Dashboard', run: () => setWorkspaceMode('dashboard') },
      { id: 'cmd-view-split', category: 'View', icon: '◫', label: 'Switch to Split View', run: () => setWorkspaceMode('split') },
      { id: 'tpl-default', category: 'Templates', icon: '🔥', label: 'Load Template: Turbine Overheat', run: () => loadTemplate('default') },
      { id: 'tpl-anomaly', category: 'Templates', icon: '〰', label: 'Load Template: Vibration Anomaly', run: () => loadTemplate('anomaly') },
      { id: 'tpl-expr', category: 'Templates', icon: '🚀', label: 'Load Template: Dynamic Expression DSL', run: () => loadTemplate('expression') },
      { id: 'tpl-fanout', category: 'Templates', icon: '🌿', label: 'Load Template: Multi-Channel Fan-Out', run: () => loadTemplate('fanout') },
    ];
    for (const group of NODE_LIBRARY) {
      for (const node of group.items) {
        items.push({
          id: `add-${group.category}-${node.label}`,
          category: 'Add Node',
          icon: node.icon || '＋',
          label: `Add ${node.label}`,
          desc: node.desc,
          keywords: `${group.category} ${node.tag || ''}`,
          run: () => addNode(node.type, node.defaults),
        });
      }
    }
    return items;
  }, [
    activityMeta.fxEnabled,
    activityStore,
    addNode,
    compileGraph,
    exportGraphJson,
    handleDuplicate,
    handleRedo,
    handleUndo,
    loadTemplate,
    newGraph,
    reactFlowInstance,
    runAutoLayout,
    simRunning,
    simulateGraph,
    toggleLiveSim,
    triggerImportJson,
    validateGraph,
  ]);

  return (
    <div className="app-shell">
      <header className="topbar">
        <div className="topbar-title">
          <h1>NexusFlow</h1>
          <p>Visual IoT Telemetry &amp; Rule Engine</p>
        </div>
        <div className="topbar-status">
          <span className={`live-pill ${liveStatus}`}>
            <span className="live-dot" />
            {liveLabel}
          </span>
          <span className={`rule-pill ${isActive ? 'active' : ''}`}>
            {isActive
              ? `${activeRules.length + (localRuleArmed ? 1 : 0)} rule${activeRules.length + (localRuleArmed ? 1 : 0) === 1 ? '' : 's'} active`
              : 'No active rules'}
          </span>
          {lastError ? <span className="live-error">{lastError}</span> : null}
          <span className="user-chip" title={`${user?.name || user?.email} (${user?.provider || 'session'})`}>
            {user?.provider === 'google' && <span className="provider-badge google">G</span>}
            {user?.provider === 'facebook' && <span className="provider-badge facebook">f</span>}
            {user?.provider === 'demo' && <span className="provider-badge demo">Demo</span>}
            {user?.provider === 'guest' && <span className="provider-badge guest">Guest</span>}
            {(!user?.provider || user?.provider === 'email' || user?.provider === 'password') && (
              <span className="provider-badge email">✉</span>
            )}
            <span className="user-name-text">{user?.name || user?.email}</span>
            {user?.isOffline && <span className="offline-tag">Local</span>}
          </span>
          <button className="link-button" onClick={logout}>Sign out</button>
        </div>
        <div className="toolbar">
          <div className="workspace-mode-switch" role="group" aria-label="Workspace view mode">
            <button
              type="button"
              aria-pressed={workspaceMode === 'canvas'}
              className={`mode-btn ${workspaceMode === 'canvas' ? 'active' : ''}`}
              onClick={() => setWorkspaceMode('canvas')}
            >
              Rule Canvas
            </button>
            <button
              type="button"
              aria-pressed={workspaceMode === 'dashboard'}
              className={`mode-btn ${workspaceMode === 'dashboard' ? 'active' : ''}`}
              onClick={() => setWorkspaceMode('dashboard')}
            >
              Live Dashboard
            </button>
            <button
              type="button"
              aria-pressed={workspaceMode === 'split'}
              className={`mode-btn ${workspaceMode === 'split' ? 'active' : ''}`}
              onClick={() => setWorkspaceMode('split')}
            >
              Split View
            </button>
          </div>
          <div className="toolbar-group ide-edit-group" role="group" aria-label="Edit actions">
            <button type="button" onClick={handleUndo} disabled={history.past.length === 0} title="Undo (Ctrl+Z)" aria-label="Undo">↩</button>
            <button type="button" onClick={handleRedo} disabled={history.future.length === 0} title="Redo (Ctrl+Shift+Z)" aria-label="Redo">↪</button>
            <button type="button" onClick={handleDuplicate} disabled={!selectedNodeId} title="Duplicate Selected (Ctrl+D)" aria-label="Duplicate selected node">⧉</button>
            <button type="button" onClick={() => runAutoLayout('LR')} disabled={nodes.length === 0} title="Auto-Layout DAG (Ctrl+L)">⊞ Layout</button>
          </div>
          <div className="toolbar-group">
            <select
              className="ide-template-select"
              value=""
              aria-label="Load preset template"
              onChange={(e) => {
                if (e.target.value) loadTemplate(e.target.value);
              }}
            >
              <option value="">Templates…</option>
              <option value="default">Turbine Overheat</option>
              <option value="anomaly">Vibration Anomaly</option>
              <option value="expression">Expression DSL Pipeline</option>
              <option value="fanout">Multi-Channel Fan-Out</option>
            </select>
            <button type="button" onClick={triggerImportJson} title="Import graph JSON">⤒ Import</button>
            <button type="button" onClick={exportGraphJson} title="Export graph JSON">⤓ Export</button>
          </div>
          <button type="button" onClick={validateGraph} disabled={busy}>Validate</button>
          <button type="button" onClick={compileGraph} disabled={busy}>Compile</button>
          <button type="button" onClick={simulateGraph} disabled={busy}>Simulate</button>
          <button type="button" className="primary" onClick={activateGraph} disabled={busy}>
            {isActive ? 'Armed' : 'Activate'}
          </button>
          {isActive && (
            <button type="button" className="danger" onClick={() => deactivateGraph(null)} disabled={busy}>Stop</button>
          )}
          <button type="button" onClick={sendTestTelemetry} disabled={busy}>Push Test</button>
          <button
            type="button"
            className="ide-cmd-btn"
            onClick={() => setPaletteOpen(true)}
            title="Open Command Palette (Ctrl+K)"
          >
            <span>Commands</span>
            <kbd className="ide-kbd">⌘K</kbd>
          </button>
        </div>
        <input
          ref={importInputRef}
          type="file"
          accept=".json,application/json"
          style={{ display: 'none' }}
          onChange={handleImportFile}
        />
      </header>

      {/* Mobile Workspace View Switcher (< 960px) */}
      <nav className="mobile-view-nav" aria-label="Mobile workspace view switcher">
        <button
          type="button"
          aria-pressed={mobileView === 'library' && workspaceMode !== 'dashboard'}
          className={`mobile-tab-btn ${mobileView === 'library' && workspaceMode !== 'dashboard' ? 'active' : ''}`}
          onClick={() => {
            setMobileView('library');
            if (workspaceMode === 'dashboard') setWorkspaceMode('canvas');
          }}
        >
          <span className="mobile-tab-icon" aria-hidden="true">📚</span>
          <span>Library</span>
        </button>
        <button
          type="button"
          aria-pressed={mobileView === 'canvas' && workspaceMode !== 'dashboard'}
          className={`mobile-tab-btn ${mobileView === 'canvas' && workspaceMode !== 'dashboard' ? 'active' : ''}`}
          onClick={() => {
            setMobileView('canvas');
            if (workspaceMode === 'dashboard') setWorkspaceMode('canvas');
          }}
        >
          <span className="mobile-tab-icon" aria-hidden="true">⚡</span>
          <span>Canvas</span>
        </button>
        <button
          type="button"
          aria-pressed={mobileView === 'sidebar' && workspaceMode !== 'dashboard'}
          className={`mobile-tab-btn ${mobileView === 'sidebar' && workspaceMode !== 'dashboard' ? 'active' : ''}`}
          onClick={() => {
            setMobileView('sidebar');
            if (workspaceMode === 'dashboard') setWorkspaceMode('canvas');
          }}
        >
          <span className="mobile-tab-icon" aria-hidden="true">🔔</span>
          <span>Inspector</span>
        </button>
        <button
          type="button"
          aria-pressed={workspaceMode === 'dashboard'}
          className={`mobile-tab-btn ${workspaceMode === 'dashboard' ? 'active' : ''}`}
          onClick={() => {
            setMobileView('dashboard');
            setWorkspaceMode('dashboard');
          }}
        >
          <span className="mobile-tab-icon" aria-hidden="true">📈</span>
          <span>Charts</span>
        </button>
      </nav>

      {workspaceMode === 'dashboard' ? (
        <main className="workspace-dashboard-only">
          <LiveDashboardPanel
            liveStatus={liveStatus}
            wsUrl={wsUrl}
            subscribe={subscribe}
            telemetrySeries={telemetrySeries}
            alerts={allAlerts}
            activeRulesCount={activeRules.length + (localRuleArmed ? 1 : 0)}
            nodes={nodes}
            onPushTestTelemetry={sendTestTelemetry}
            onPushWsTelemetry={sendWsTestTelemetry}
            onClearTelemetry={clearTelemetry}
            onInjectDemoBatch={(batch) => ingestTelemetryBatch(batch, { transport: 'demo-stream' })}
            onNotify={showToast}
          />
        </main>
      ) : (
      <main className={`workspace workspace-week2 mobile-view-${mobileView} ${workspaceMode === 'split' ? 'workspace-split' : ''}`}>
        <aside className="palette">
          <div className="palette-header">
            <h2>Node Library</h2>
            <span className="palette-badge-total">
              {NODE_LIBRARY.reduce((acc, g) => acc + g.items.length, 0)} Nodes
            </span>
          </div>
          <div className="palette-instruction">
            Drag nodes onto canvas or click <strong>+</strong> to add.
          </div>
          <div className="palette-search-wrap">
            <span className="palette-search-icon" aria-hidden="true">🔍</span>
            <input
              type="text"
              className="palette-search-input"
              placeholder="Filter library nodes..."
              value={librarySearch}
              onChange={(e) => setLibrarySearch(e.target.value)}
              aria-label="Filter library nodes"
            />
            {librarySearch && (
              <button
                type="button"
                className="palette-search-clear"
                onClick={() => setLibrarySearch('')}
                title="Clear filter"
              >
                ×
              </button>
            )}
          </div>
          {filteredLibrary.map((group) => (
            <div key={group.category} className={`palette-group group-${group.category.toLowerCase().replace(/\s+/g, '-')}`}>
              <div className="palette-group-title">
                <span className="palette-cat-icon">{group.icon || '📁'}</span>
                <span className="palette-cat-text">{group.category}</span>
                <span className="palette-cat-count">{group.items.length}</span>
              </div>
              <div className="palette-items">
                {group.items.map((item) => (
                  <div
                    key={item.label}
                    className={`palette-item-draggable type-${item.type}`}
                    draggable
                    onDragStart={(e) => onDragStart(e, item.type, item.defaults)}
                    title={`Drag ${item.label} onto canvas`}
                  >
                    <span className="drag-handle" title="Drag onto canvas">⋮⋮</span>
                    <span className="palette-item-icon">{item.icon || '📦'}</span>
                    <div className="palette-item-info">
                      <div className="item-label">{item.label}</div>
                      {item.desc && <div className="palette-item-desc">{item.desc}</div>}
                    </div>
                    {item.tag && <span className="palette-item-tag">{item.tag}</span>}
                    <button
                      type="button"
                      className="palette-add-btn"
                      onClick={() => addNode(item.type, item.defaults)}
                      title={`Add ${item.label} to canvas`}
                    >
                      +
                    </button>
                  </div>
                ))}
              </div>
            </div>
          ))}
          {filteredLibrary.length === 0 && (
            <div className="palette-empty-search">
              No nodes matching &ldquo;{librarySearch}&rdquo;
            </div>
          )}

          <div className="palette-group saved-graphs">
            <div className="palette-group-title">Saved Graphs</div>
            <div className="save-row">
              <input
                value={graphName}
                onChange={(e) => setGraphName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') saveGraph();
                }}
                placeholder="Graph name"
                aria-label="Graph name"
              />
              <button type="button" onClick={saveGraph} disabled={savedBusy}>{loadedGraphId ? 'Update' : 'Save'}</button>
            </div>
            {confirmNewGraph ? (
              <div className="inline-confirm-row" role="group" aria-label="Confirm clearing canvas">
                <span>Clear canvas?</span>
                <button type="button" className="danger confirm-yes" onClick={newGraph} disabled={savedBusy}>Clear</button>
                <button type="button" onClick={() => setConfirmNewGraph(false)}>Cancel</button>
              </div>
            ) : (
              <button type="button" className="saved-refresh" onClick={newGraph} disabled={savedBusy}>New graph</button>
            )}
            <div className="saved-list">
              {savedGraphs.length === 0
                ? <div className="palette-help">No saved graphs yet.</div>
                : savedGraphs.map((item) => {
                  const ruleRunning = activeRules.some((rule) => rule.graphId === String(item._id));
                  const confirmingDelete = confirmDeleteId === item._id;
                  return (
                    <div className={`saved-item ${confirmingDelete ? 'confirming' : ''}`} key={item._id}>
                      {confirmingDelete ? (
                        <>
                          <span className="saved-confirm-label">Delete &ldquo;{item.name}&rdquo;?</span>
                          <button
                            type="button"
                            className="saved-delete danger"
                            onClick={() => deleteGraph(item._id)}
                            disabled={savedBusy}
                            aria-label={`Confirm delete ${item.name}`}
                          >
                            Yes
                          </button>
                          <button
                            type="button"
                            className="saved-cancel"
                            onClick={() => setConfirmDeleteId(null)}
                            aria-label="Cancel delete"
                          >
                            No
                          </button>
                        </>
                      ) : (
                        <>
                          <button type="button" className="saved-load" onClick={() => loadGraph(item._id)} title={`Load ${item.name}`}>
                            {item.name}
                            {item.localOnly && <span className="offline-tag" style={{ marginLeft: 6 }}>local</span>}
                          </button>
                          <button
                            type="button"
                            className={`saved-activate ${ruleRunning ? 'active' : ''}`}
                            onClick={() => activateSavedGraph(item._id)}
                            disabled={savedBusy}
                            title={ruleRunning ? `Re-activate ${item.name}` : `Activate ${item.name}`}
                            aria-label={ruleRunning ? `Re-activate ${item.name}` : `Activate ${item.name}`}
                          >
                            ▶
                          </button>
                          <button
                            type="button"
                            className="saved-delete"
                            onClick={() => setConfirmDeleteId(item._id)}
                            title="Delete saved graph"
                            aria-label={`Delete ${item.name}`}
                          >
                            ×
                          </button>
                        </>
                      )}
                    </div>
                  );
                })}
            </div>
            <button type="button" className="saved-refresh" onClick={fetchSavedGraphs} disabled={savedBusy}>Refresh list</button>
          </div>

          <div className="palette-help">
            <div><strong>Shortcuts:</strong> <code>Ctrl+K</code> palette · <code>Ctrl+Z</code> undo · <code>Ctrl+D</code> duplicate · <code>Ctrl+L</code> layout</div>
            <div><strong>Flow:</strong> Data Source → Math Operation(s) → Action Trigger</div>
            <div><strong>Local Engine:</strong> Runs 100% in-browser with zero backend needed.</div>
            <div><strong>WS:</strong> <code>{wsUrl}</code></div>
          </div>
        </aside>

        <section className="canvas-wrap" ref={reactFlowWrapper}>
          <LiveSimulatorBar
            running={simRunning}
            waveform={simWaveform}
            intervalMs={simIntervalMs}
            baseline={simBaseline}
            amplitude={simAmplitude}
            tickCount={simTicks}
            onToggle={toggleLiveSim}
            onChangeWaveform={setSimWaveform}
            onChangeInterval={setSimIntervalMs}
            onChangeBaseline={setSimBaseline}
            onChangeAmplitude={setSimAmplitude}
            onPulseOnce={emitSyntheticEvent}
          />
          <ReactFlow
            nodes={nodes}
            edges={edges}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onInit={setReactFlowInstance}
            onDrop={onDrop}
            onDragOver={onDragOver}
            onNodesDelete={onNodesDelete}
            onNodeClick={onNodeClick}
            onPaneClick={onPaneClick}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            connectionLineType="smoothstep"
            connectionLineStyle={{ stroke: '#c94a18', strokeWidth: 2.5, strokeDasharray: '6 4' }}
            deleteKeyCode={['Backspace', 'Delete']}
            fitView
          >
            <Background color="#cfc7b7" gap={18} size={1.2} />
            <MiniMap
              nodeColor={(node) => {
                if (node.type === 'dataSource' || node.type === 'source') return '#0f766e';
                if (node.type === 'mathOperation' || node.type === 'filter') return '#1d4ed8';
                if (node.type === 'actionTrigger' || node.type === 'action') return '#c2410c';
                return '#8d8677';
              }}
              nodeStrokeWidth={2}
              pannable
              zoomable
            />
            <Controls />
            <Panel position="top-left" className="hint-panel">
              Drag nodes from the palette or handles to connect. Press <strong>Delete/Backspace</strong> to remove. Activate to run rules in real-time.
            </Panel>
            <Panel position="bottom-center" className={`flow-hud-panel ${activityMeta.activeEdgeCount > 0 || activityMeta.activeNodeCount > 0 ? 'streaming' : ''}`}>
              <span className={`flow-hud-dot ${activityMeta.fxEnabled ? (isActive ? 'armed' : 'ready') : 'muted'}`} />
              <span className="flow-hud-status">
                {!activityMeta.fxEnabled
                  ? 'Flow FX Paused'
                  : activityMeta.activeEdgeCount > 0
                    ? `Streaming (${activityMeta.activeEdgeCount} wire${activityMeta.activeEdgeCount === 1 ? '' : 's'})`
                    : isActive
                      ? 'Pipeline Armed'
                      : 'Flow FX Ready'}
              </span>
              <span className="flow-hud-count">{activityMeta.totalPulses} pulses</span>
              <span className="flow-hud-legend" aria-hidden="true">
                <span className="legend-item"><i className="legend-swatch data" />Data</span>
                <span className="legend-item"><i className="legend-swatch alert" />Alert</span>
                <span className="legend-item"><i className="legend-swatch filtered" />Filtered</span>
              </span>
              <button
                type="button"
                aria-pressed={activityMeta.fxEnabled}
                className={`flow-hud-toggle ${activityMeta.fxEnabled ? 'active' : ''}`}
                onClick={() => activityStore?.setFxEnabled(!activityMeta.fxEnabled)}
                title={activityMeta.fxEnabled ? 'Pause wire glow animations' : 'Enable wire glow animations'}
              >
                {activityMeta.fxEnabled ? 'FX On' : 'FX Off'}
              </button>
            </Panel>
            <Panel position="top-right" className={`live-alert-panel ${allAlerts.length ? 'active' : ''}`}>
              <div className="live-alert-title">Live Alerts <span>{allAlerts.length}</span></div>
              {allAlerts[0] ? (
                <>
                  <div className="live-alert-message">{allAlerts[0].message}</div>
                  <div className="live-alert-meta">
                    {allAlerts[0].ruleName ? `${allAlerts[0].ruleName} · ` : ''}
                    {allAlerts[0].label || allAlerts[0].nodeId} · {formatTime(allAlerts[0].triggeredAt || allAlerts[0].createdAt)}
                  </div>
                </>
              ) : (
                <div className="live-alert-empty">No alerts received yet.</div>
              )}
            </Panel>
          </ReactFlow>
        </section>

        <aside className="sidebar sidebar-week2">
          <div className="sidebar-section">
            <div className="sidebar-header">
              <h2>Active Rules{(activeRules.length + (localRuleArmed ? 1 : 0)) ? ` (${activeRules.length + (localRuleArmed ? 1 : 0)})` : ''}</h2>
              {(activeRules.length > 0 || localRuleArmed) && (
                <button className="danger" onClick={() => deactivateGraph(null)} disabled={busy}>Stop all</button>
              )}
            </div>
            {activeRules.length === 0 && !localRuleArmed ? (
              <div className="config-empty">
                No rules running. Click <strong>Activate</strong> or <strong>Live Sim</strong> to run in-browser.
              </div>
            ) : (
              <div className="active-rule-list">
                {localRuleArmed && (
                  <div className="active-rule-item" key="local-browser-runtime">
                    <div className="active-rule-top">
                      <span className="active-rule-name">{graphName || 'Browser Pipeline'} <span className="offline-tag">browser</span></span>
                      <button
                        className="saved-delete"
                        onClick={() => deactivateGraph('local')}
                        title="Stop browser runtime"
                      >
                        ×
                      </button>
                    </div>
                    <div className="active-rule-meta">
                      local engine · {nodes.length} nodes · {edges.length} wires{simRunning ? ' · streaming' : ''}
                    </div>
                  </div>
                )}
                {activeRules.map((rule) => (
                  <div className="active-rule-item" key={rule.runtimeId}>
                    <div className="active-rule-top">
                      <span className="active-rule-name">{rule.name || rule.runtimeId}</span>
                      <button
                        className="saved-delete"
                        onClick={() => deactivateGraph(rule.runtimeId)}
                        disabled={busy}
                        title={`Stop ${rule.name || rule.runtimeId}`}
                      >
                        ×
                      </button>
                    </div>
                    <div className="active-rule-meta">
                      {rule.graphId ? 'saved graph' : 'canvas'} · {rule.nodeCount} nodes · {rule.activeGraph?.actionNodeIds?.length || 0} action(s)
                    </div>
                    <div className="active-rule-meta">
                      started {formatTime(rule.activatedAt)}{rule.ownerEmail ? ` · ${rule.ownerEmail}` : ''}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="sidebar-section">
            <div className="sidebar-header">
              <h2>Node Configuration</h2>
              {selectedNodeId && <button className="danger" onClick={deleteSelected}>Delete</button>}
            </div>
            <NodeConfigPanel
              node={selectedNode}
              onChange={updateNodeData}
              onTestIntegration={testIntegrationNode}
              testBusy={integrationTestBusy}
              testResult={integrationTestResult}
            />
          </div>

          <div className="sidebar-section grow">
            <div className="sidebar-header">
              <div className="tab-row" role="tablist" aria-label="Inspector output tabs">
                <button type="button" role="tab" aria-selected={outputTab === 'output'} className={`tab ${outputTab === 'output' ? 'active' : ''}`} onClick={() => setOutputTab('output')}>Output</button>
                <button type="button" role="tab" aria-selected={outputTab === 'debug'} className={`tab ${outputTab === 'debug' ? 'active' : ''}`} onClick={() => setOutputTab('debug')}>
                  Debug{debugTrace?.steps?.length ? ` (${debugTrace.steps.length})` : ''}
                </button>
                <button type="button" role="tab" aria-selected={outputTab === 'alerts'} className={`tab ${outputTab === 'alerts' ? 'active' : ''}`} onClick={() => setOutputTab('alerts')}>
                  Alerts{allAlerts.length ? ` (${allAlerts.length})` : ''}
                </button>
                <button type="button" role="tab" aria-selected={outputTab === 'telemetry'} className={`tab ${outputTab === 'telemetry' ? 'active' : ''}`} onClick={() => setOutputTab('telemetry')}>Live Data</button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={outputTab === 'integrations'}
                  className={`tab ${outputTab === 'integrations' ? 'active' : ''}`}
                  onClick={() => {
                    setOutputTab('integrations');
                    fetchIntegrations();
                  }}
                >
                  Hooks{deliveries.length ? ` (${deliveries.length})` : ''}
                </button>
              </div>
              <div className="header-actions">
                {outputTab === 'alerts' && allAlerts.length > 0 && <button type="button" onClick={clearAllAlerts}>Clear</button>}
                {outputTab === 'output' && compileResult && <button type="button" onClick={clearCompileResult}>Clear Result</button>}
                {outputTab === 'output' && serialized && !compileResult && <button type="button" onClick={clearSerialized}>Clear</button>}
              </div>
            </div>
            <div className="tab-body">
              {outputTab === 'output' && (
                <pre className="json-preview">{
                  compileResult
                    ? JSON.stringify(compileResult, null, 2)
                    : (serialized || 'Use "Validate", "Compile", "Simulate", or press Ctrl+K for the Command Palette.')
                }</pre>
              )}
              {outputTab === 'debug' && (
                <StepDebuggerPanel
                  trace={debugTrace}
                  stepIndex={debugStepIndex}
                  playing={debugPlaying}
                  onStepChange={setDebugStepIndex}
                  onTogglePlay={setDebugPlaying}
                  onReset={() => {
                    setDebugPlaying(false);
                    setDebugStepIndex(0);
                    setDebugTrace(null);
                  }}
                  onRunTrace={runDebugTrace}
                  onSelectNode={(nodeId) => setSelectedNodeId(nodeId)}
                />
              )}
              {outputTab === 'alerts' && <AlertsPanel alerts={allAlerts} isActive={isActive} />}
              {outputTab === 'telemetry' && (
                <TelemetryPanel
                  points={telemetry}
                  series={telemetrySeries}
                  nodes={nodes}
                  onOpenDashboard={() => setWorkspaceMode('dashboard')}
                />
              )}
              {outputTab === 'integrations' && (
                <IntegrationsPanel
                  deliveries={deliveries}
                  mockSms={mockSms}
                  mockWebhooks={mockWebhooks}
                  loading={integrationsLoading}
                  onRefresh={fetchIntegrations}
                  onClearSms={clearMockSms}
                  onClearWebhooks={clearMockWebhooks}
                />
              )}
            </div>
          </div>
        </aside>
        {workspaceMode === 'split' && (
          <div className="split-dashboard-pane">
            <LiveDashboardPanel
              liveStatus={liveStatus}
              wsUrl={wsUrl}
              subscribe={subscribe}
              telemetrySeries={telemetrySeries}
              alerts={allAlerts}
              activeRulesCount={activeRules.length + (localRuleArmed ? 1 : 0)}
              nodes={nodes}
              onPushTestTelemetry={sendTestTelemetry}
              onPushWsTelemetry={sendWsTestTelemetry}
              onClearTelemetry={clearTelemetry}
              onInjectDemoBatch={(batch) => ingestTelemetryBatch(batch, { transport: 'demo-stream' })}
              onNotify={showToast}
            />
          </div>
        )}
      </main>
      )}
      <CommandPaletteModal
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        commands={commandPaletteItems}
      />
      {toastMsg && (
        <div className="ide-toast" role="status" aria-live="polite">
          {toastMsg}
        </div>
      )}
    </div>
  );
}

export default function CanvasPage() {
  return (
    <ReactFlowProvider>
      <CanvasActivityProvider>
        <CanvasFlowInner />
      </CanvasActivityProvider>
    </ReactFlowProvider>
  );
}
