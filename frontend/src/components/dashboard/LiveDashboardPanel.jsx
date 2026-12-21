import { useEffect, useMemo, useRef, useState } from 'react';
import {
  appendRollingPoints,
  buildAlertHistogram,
  buildMultiSeriesMap,
  buildSingleSeriesData,
  computeStreamStats,
  extractGraphThresholds,
  extractSeriesDescriptors,
} from '../../utils/streamDashboard';
import { formatTime } from '../../utils/format';
import { SvgStreamAreaChart } from './SvgStreamAreaChart';
import { CanvasMultiStreamChart } from './CanvasMultiStreamChart';
import { AlertFrequencyBarChart } from './AlertFrequencyBarChart';

const MAX_BUFFER_POINTS = 300;

/**
 * Live WebSocket Dashboard subscribing directly to `telemetry` and `alert` streams.
 * Combines Recharts-style SVG Area/Threshold charts, Chart.js-style Canvas2D multi-series
 * rendering, and rolling alert frequency analytics.
 */
export function LiveDashboardPanel({
  liveStatus = 'offline',
  wsUrl = '',
  subscribe,
  telemetrySeries = [],
  alerts = [],
  activeRulesCount = 0,
  nodes = [],
  onPushTestTelemetry,
  onPushWsTelemetry,
  onClearTelemetry,
  onInjectDemoBatch,
  onNotify,
}) {
  const [buffer, setBuffer] = useState(() => appendRollingPoints([], telemetrySeries, MAX_BUFFER_POINTS));
  const [liveAlerts, setLiveAlerts] = useState(() => alerts);
  const [paused, setPaused] = useState(false);
  const [queuedCount, setQueuedCount] = useState(0);
  const [selectedSeries, setSelectedSeries] = useState('all');
  const [windowSize, setWindowSize] = useState(60);
  const [movingAvgWindow, setMovingAvgWindow] = useState(5);
  const [hiddenMultiKeys, setHiddenMultiKeys] = useState([]);
  const [demoStreaming, setDemoStreaming] = useState(false);

  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const queuedPointsRef = useRef([]);
  const queuedAlertsRef = useRef([]);
  const demoTickRef = useRef(0);

  // Keep initial / external clear in sync when unpaused
  useEffect(() => {
    if (telemetrySeries.length === 0 && !pausedRef.current && queuedPointsRef.current.length === 0) {
      setBuffer([]);
    }
  }, [telemetrySeries.length]);

  useEffect(() => {
    if (!paused) {
      setLiveAlerts(alerts);
    }
  }, [alerts, paused]);

  // Subscribe directly to WebSocket telemetry and alert streams
  useEffect(() => {
    if (typeof subscribe !== 'function') return undefined;

    const unsubTelemetry = subscribe('telemetry', (payload) => {
      const points = Array.isArray(payload?.points) ? payload.points : [];
      if (points.length === 0) return;

      if (pausedRef.current) {
        queuedPointsRef.current = appendRollingPoints(
          queuedPointsRef.current,
          points,
          MAX_BUFFER_POINTS
        );
        setQueuedCount(queuedPointsRef.current.length);
        return;
      }

      setBuffer((prev) => appendRollingPoints(prev, points, MAX_BUFFER_POINTS));
    });

    const unsubAlert = subscribe('alert', (alert) => {
      if (!alert) return;
      if (pausedRef.current) {
        queuedAlertsRef.current = [alert, ...queuedAlertsRef.current].slice(0, 80);
        return;
      }
      setLiveAlerts((prev) => [alert, ...prev].slice(0, 80));
    });

    return () => {
      unsubTelemetry?.();
      unsubAlert?.();
    };
  }, [subscribe]);

  // Built-in local demo stream simulator for offline/guest visualization
  useEffect(() => {
    if (!demoStreaming) return undefined;

    const sourceNode = nodes.find((n) => n.type === 'dataSource');
    const primaryDevice = String(sourceNode?.data?.deviceId || 'turbine-01');
    const primaryMetric = String(sourceNode?.data?.metric || 'temperature');
    const primaryUnit = String(sourceNode?.data?.unit || 'C');

    const emitBatch = () => {
      demoTickRef.current += 1;
      const t = demoTickRef.current;
      const now = Date.now();
      const wave = 76 + Math.sin(t * 0.35) * 10 + (Math.random() - 0.5) * 3;
      const vibWave = 4.2 + Math.cos(t * 0.45) * 1.8 + (Math.random() - 0.5) * 0.6;

      const batch = [
        {
          deviceId: primaryDevice,
          metric: primaryMetric,
          value: Number(wave.toFixed(2)),
          unit: primaryUnit,
          timestamp: new Date(now).toISOString(),
          source: 'demo-stream',
        },
        {
          deviceId: 'pump-02',
          metric: 'vibration',
          value: Number(vibWave.toFixed(2)),
          unit: 'mm/s',
          timestamp: new Date(now + 25).toISOString(),
          source: 'demo-stream',
        },
      ];

      if (typeof onInjectDemoBatch === 'function') {
        onInjectDemoBatch(batch);
      } else {
        setBuffer((prev) => appendRollingPoints(prev, batch, MAX_BUFFER_POINTS));
      }
    };

    emitBatch();
    const timer = setInterval(emitBatch, 900);
    return () => clearInterval(timer);
  }, [demoStreaming, nodes, onInjectDemoBatch]);

  const togglePause = () => {
    if (paused) {
      const pendingPts = queuedPointsRef.current;
      const pendingAlerts = queuedAlertsRef.current;
      queuedPointsRef.current = [];
      queuedAlertsRef.current = [];
      setQueuedCount(0);
      if (pendingPts.length > 0) {
        setBuffer((prev) => appendRollingPoints(prev, pendingPts, MAX_BUFFER_POINTS));
      }
      if (pendingAlerts.length > 0) {
        setLiveAlerts((prev) => [...pendingAlerts, ...prev].slice(0, 80));
      }
      setPaused(false);
      onNotify?.(pendingPts.length > 0 ? `Resumed stream (+${pendingPts.length} queued)` : 'Stream resumed');
    } else {
      setPaused(true);
      onNotify?.('Stream paused — incoming frames buffered');
    }
  };

  const handleClear = () => {
    queuedPointsRef.current = [];
    queuedAlertsRef.current = [];
    setQueuedCount(0);
    setBuffer([]);
    onClearTelemetry?.();
    onNotify?.('Dashboard telemetry cleared');
  };

  const seriesDescriptors = useMemo(() => extractSeriesDescriptors(buffer), [buffer]);

  // Auto-select first stream if selectedSeries disappeared
  const effectiveSeries = useMemo(() => {
    if (selectedSeries === 'all') return 'all';
    if (seriesDescriptors.some((s) => s.key === selectedSeries)) return selectedSeries;
    return 'all';
  }, [selectedSeries, seriesDescriptors]);

  const singleSeriesData = useMemo(
    () =>
      buildSingleSeriesData(buffer, {
        seriesKey: effectiveSeries,
        maxPoints: windowSize,
        movingAvgWindow: movingAvgWindow > 1 ? movingAvgWindow : 1,
      }),
    [buffer, effectiveSeries, windowSize, movingAvgWindow]
  );

  const multiSeries = useMemo(
    () =>
      buildMultiSeriesMap(buffer, {
        maxPointsPerSeries: windowSize,
        hiddenKeys: [],
      }),
    [buffer, windowSize]
  );

  const thresholds = useMemo(() => extractGraphThresholds(nodes), [nodes]);
  const stats = useMemo(
    () => computeStreamStats(singleSeriesData, liveAlerts),
    [singleSeriesData, liveAlerts]
  );

  const alertBuckets = useMemo(
    () => buildAlertHistogram(liveAlerts, { bucketCount: 10, bucketMs: 30000 }),
    [liveAlerts]
  );

  const toggleMultiKey = (key) => {
    setHiddenMultiKeys((prev) =>
      prev.includes(key) ? prev.filter((k) => k !== key) : [...prev, key]
    );
  };

  return (
    <section className="live-dashboard" aria-label="Live WebSocket Telemetry Dashboard">
      <div className="dashboard-header">
        <div className="dashboard-title-block">
          <div className="dashboard-eyebrow">
            <span className={`live-pill ${liveStatus}`}>
              <span className="live-dot" />
              {liveStatus === 'live'
                ? 'WS Stream Subscribed'
                : liveStatus === 'reconnecting'
                  ? 'WS Reconnecting'
                  : liveStatus === 'connecting'
                    ? 'WS Connecting'
                    : 'WS Offline'}
            </span>
            {demoStreaming && <span className="demo-stream-badge">Demo Generator Active</span>}
            {paused && (
              <span className="paused-badge">
                Paused{queuedCount > 0 ? ` (${queuedCount} queued)` : ''}
              </span>
            )}
          </div>
          <h2>Live Telemetry Dashboard</h2>
          <p className="dashboard-sub">
            Subscribing to <code>{wsUrl || '/ws'}</code> · {activeRulesCount} active rule{activeRulesCount === 1 ? '' : 's'} · {buffer.length} buffered points
          </p>
        </div>

        <div className="dashboard-actions">
          <button
            type="button"
            aria-pressed={demoStreaming}
            className={demoStreaming ? 'primary' : ''}
            onClick={() => {
              setDemoStreaming((v) => {
                const next = !v;
                onNotify?.(next ? 'Demo stream started' : 'Demo stream stopped');
                return next;
              });
            }}
            title="Generate continuous synthetic telemetry into the dashboard stream"
          >
            {demoStreaming ? 'Stop Demo Stream' : 'Start Demo Stream'}
          </button>
          <button
            type="button"
            aria-pressed={paused}
            className={paused ? 'active-warn' : ''}
            onClick={togglePause}
            title={paused ? 'Resume live chart updates and flush queued frames' : 'Freeze charts while buffering incoming WebSocket frames'}
          >
            {paused ? `Resume${queuedCount ? ` (+${queuedCount})` : ''}` : 'Pause Stream'}
          </button>
          {onPushTestTelemetry && (
            <button type="button" onClick={onPushTestTelemetry}>
              Push HTTP Batch
            </button>
          )}
          {onPushWsTelemetry && (
            <button
              type="button"
              onClick={onPushWsTelemetry}
              disabled={liveStatus !== 'live'}
              title={liveStatus === 'live' ? 'Send telemetry points over WebSocket' : 'Connect with an active session to push via WS'}
            >
              Push via WS
            </button>
          )}
          <button type="button" onClick={handleClear}>
            Clear
          </button>
        </div>
      </div>

      {/* KPI Strip */}
      <div className="kpi-grid">
        <div className="kpi-card">
          <div className="kpi-label">Latest Reading</div>
          <div className="kpi-value">
            {stats.latest !== null ? `${stats.latest.toFixed(2)} ${stats.unit}` : '—'}
          </div>
          <div className={`kpi-meta ${stats.delta > 0 ? 'up' : stats.delta < 0 ? 'down' : ''}`}>
            {stats.delta !== null
              ? `Δ ${stats.delta >= 0 ? '+' : ''}${stats.delta.toFixed(2)} from prev`
              : 'No samples yet'}
          </div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Rolling Average</div>
          <div className="kpi-value">
            {stats.avg !== null ? `${stats.avg.toFixed(2)} ${stats.unit}` : '—'}
          </div>
          <div className="kpi-meta">Over {stats.count} visible samples</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Min / Max Envelope</div>
          <div className="kpi-value">
            {stats.min !== null && stats.max !== null
              ? `${stats.min.toFixed(1)} – ${stats.max.toFixed(1)}`
              : '—'}
          </div>
          <div className="kpi-meta">{stats.unit || 'raw units'}</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Stream Rate</div>
          <div className="kpi-value">{stats.ratePerSec.toFixed(2)} pts/s</div>
          <div className="kpi-meta">15s sliding throughput</div>
        </div>

        <div className="kpi-card">
          <div className="kpi-label">Triggered Alerts</div>
          <div className="kpi-value alert-count">{stats.alertCount}</div>
          <div className="kpi-meta">Live WebSocket rule hits</div>
        </div>
      </div>

      {/* Controls Bar */}
      <div className="dashboard-controls">
        <label className="control-field">
          <span>Stream Filter</span>
          <select value={effectiveSeries} onChange={(e) => setSelectedSeries(e.target.value)}>
            <option value="all">All Streams ({seriesDescriptors.length})</option>
            {seriesDescriptors.map((s) => (
              <option key={s.key} value={s.key}>
                {s.label} ({s.count})
              </option>
            ))}
          </select>
        </label>

        <label className="control-field">
          <span>Window</span>
          <select value={windowSize} onChange={(e) => setWindowSize(Number(e.target.value))}>
            <option value={30}>30 pts</option>
            <option value={60}>60 pts</option>
            <option value={120}>120 pts</option>
            <option value={240}>240 pts</option>
          </select>
        </label>

        <label className="control-field">
          <span>Moving Avg</span>
          <select value={movingAvgWindow} onChange={(e) => setMovingAvgWindow(Number(e.target.value))}>
            <option value={1}>Off</option>
            <option value={3}>3-pt MA</option>
            <option value={5}>5-pt MA</option>
            <option value={10}>10-pt MA</option>
            <option value={20}>20-pt MA</option>
          </select>
        </label>
      </div>

      {/* Charts Grid */}
      <div className="dashboard-charts-grid">
        <article className="chart-card chart-card-wide">
          <div className="chart-card-header">
            <div>
              <h3>Real-Time Telemetry Stream (SVG Area + Rule Thresholds)</h3>
              <p>
                Primary feed{movingAvgWindow > 1 ? ` with ${movingAvgWindow}-sample moving average` : ''}
                {thresholds.length > 0 ? ` and ${thresholds.length} active graph threshold(s)` : ''}
              </p>
            </div>
            <div className="chart-badges">
              <span className="chart-legend-chip"><span className="dot" style={{ background: '#38bdf8' }} />Value</span>
              {movingAvgWindow > 1 && (
                <span className="chart-legend-chip"><span className="dot" style={{ background: '#a855f7' }} />Moving Avg</span>
              )}
              {thresholds.length > 0 && (
                <span className="chart-legend-chip"><span className="dot" style={{ background: '#f43f5e' }} />Threshold</span>
              )}
            </div>
          </div>
          <SvgStreamAreaChart
            data={singleSeriesData}
            thresholds={thresholds}
            showMovingAvg={movingAvgWindow > 1}
            height={255}
          />
        </article>

        <article className="chart-card">
          <div className="chart-card-header">
            <div>
              <h3>Multi-Device Stream Overlay (Canvas 2D)</h3>
              <p>High-frequency device/metric comparison</p>
            </div>
          </div>
          <CanvasMultiStreamChart
            series={multiSeries}
            thresholds={thresholds}
            hiddenKeys={hiddenMultiKeys}
            onToggleSeries={toggleMultiKey}
            height={220}
          />
        </article>

        <article className="chart-card">
          <div className="chart-card-header">
            <div>
              <h3>Live Rule Alert Frequency</h3>
              <p>Rolling 30s severity buckets from WebSocket alerts</p>
            </div>
            <div className="chart-badges">
              <span className="chart-legend-chip"><span className="dot" style={{ background: '#f43f5e' }} />Critical</span>
              <span className="chart-legend-chip"><span className="dot" style={{ background: '#f59e0b' }} />Warn</span>
              <span className="chart-legend-chip"><span className="dot" style={{ background: '#38bdf8' }} />Info</span>
            </div>
          </div>
          <AlertFrequencyBarChart buckets={alertBuckets} height={220} />
        </article>
      </div>

      {/* Latest Stream Events Table */}
      <article className="chart-card">
        <div className="chart-card-header">
          <div>
            <h3>Recent Stream Frames</h3>
            <p>Newest telemetry packets received over WebSocket / ingestion pipeline</p>
          </div>
        </div>
        {buffer.length === 0 ? (
          <div className="panel-empty">
            No telemetry packets buffered yet. Start the Demo Stream, push test telemetry, or connect a live simulator.
          </div>
        ) : (
          <div className="stream-table-wrap">
            <table className="stream-table">
              <thead>
                <tr>
                  <th>Time</th>
                  <th>Device</th>
                  <th>Metric</th>
                  <th>Value</th>
                  <th>Source</th>
                </tr>
              </thead>
              <tbody>
                {buffer.slice(-15).reverse().map((pt, idx) => (
                  <tr key={`${pt.timestampMs}-${pt.key}-${idx}`}>
                    <td>{formatTime(pt.timestamp)}</td>
                    <td><code>{pt.deviceId}</code></td>
                    <td>{pt.metric}</td>
                    <td className="num">{pt.value.toFixed(2)} {pt.unit}</td>
                    <td>{pt.source}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </article>
    </section>
  );
}
