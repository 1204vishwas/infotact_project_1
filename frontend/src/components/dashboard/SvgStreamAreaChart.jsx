import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { computeNumericDomain } from '../../utils/streamDashboard';

const DEFAULT_MARGIN = { top: 14, right: 16, bottom: 26, left: 46 };
const COMPACT_MARGIN = { top: 10, right: 10, bottom: 20, left: 38 };

/**
 * Recharts-inspired declarative SVG Area/Line chart with moving average overlay,
 * active rule threshold reference lines, and interactive crosshair tooltip.
 */
export function SvgStreamAreaChart({
  data = [],
  thresholds = [],
  showMovingAvg = true,
  height = 240,
  compact = false,
  accentColor = '#0f766e',
  movingAvgColor = '#1d4ed8',
  emptyText = 'Waiting for WebSocket telemetry stream…',
}) {
  const containerRef = useRef(null);
  const gradientId = useId().replace(/:/g, '');
  const [width, setWidth] = useState(520);
  const [hoverIndex, setHoverIndex] = useState(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;

    const updateWidth = () => {
      const next = Math.max(240, Math.floor(el.clientWidth));
      setWidth(next);
    };
    updateWidth();

    if (typeof ResizeObserver === 'function') {
      const observer = new ResizeObserver(updateWidth);
      observer.observe(el);
      return () => observer.disconnect();
    }
    window.addEventListener('resize', updateWidth);
    return () => window.removeEventListener('resize', updateWidth);
  }, []);

  const margin = compact ? COMPACT_MARGIN : DEFAULT_MARGIN;
  const plotWidth = Math.max(80, width - margin.left - margin.right);
  const plotHeight = Math.max(60, height - margin.top - margin.bottom);

  const chartGeometry = useMemo(() => {
    if (!Array.isArray(data) || data.length === 0) return null;

    const values = data.map((d) => d.value);
    const maValues = showMovingAvg ? data.map((d) => d.movingAvg) : [];
    const thresholdValues = thresholds.map((t) => t.value);
    const [yMin, yMax] = computeNumericDomain([...values, ...maValues], thresholdValues);
    const ySpan = yMax - yMin || 1;

    const xFor = (idx) => {
      if (data.length === 1) return margin.left + plotWidth / 2;
      return margin.left + (idx / (data.length - 1)) * plotWidth;
    };
    const yFor = (val) => {
      const ratio = (val - yMin) / ySpan;
      return margin.top + plotHeight - ratio * plotHeight;
    };

    const points = data.map((item, idx) => ({
      ...item,
      x: xFor(idx),
      y: yFor(item.value),
      maY: yFor(item.movingAvg),
    }));

    const linePath = points
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(2)} ${pt.y.toFixed(2)}`)
      .join(' ');

    const baselineY = margin.top + plotHeight;
    const areaPath =
      points.length > 1
        ? `${linePath} L ${points[points.length - 1].x.toFixed(2)} ${baselineY.toFixed(2)} L ${points[0].x.toFixed(2)} ${baselineY.toFixed(2)} Z`
        : '';

    const maPath =
      showMovingAvg && points.length > 1
        ? points
            .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x.toFixed(2)} ${pt.maY.toFixed(2)}`)
            .join(' ')
        : '';

    const tickCount = compact ? 3 : 4;
    const yTicks = Array.from({ length: tickCount + 1 }, (_, i) => {
      const value = yMin + (ySpan * i) / tickCount;
      return { value, y: yFor(value) };
    });

    const xTickIndices =
      points.length <= 1
        ? [0]
        : [0, Math.floor((points.length - 1) / 2), points.length - 1].filter(
            (v, idx, arr) => arr.indexOf(v) === idx
          );

    const refLines = thresholds.map((t) => ({
      ...t,
      y: yFor(t.value),
    }));

    return {
      points,
      linePath,
      areaPath,
      maPath,
      yTicks,
      xTickIndices,
      refLines,
      yMin,
      yMax,
    };
  }, [data, thresholds, showMovingAvg, plotWidth, plotHeight, margin, compact]);

  const activePoint =
    chartGeometry && hoverIndex != null && chartGeometry.points[hoverIndex]
      ? chartGeometry.points[hoverIndex]
      : null;

  const handleMouseMove = (event) => {
    if (!chartGeometry || chartGeometry.points.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const relX = event.clientX - rect.left - margin.left;
    const ratio = Math.min(1, Math.max(0, relX / plotWidth));
    const idx = Math.round(ratio * (chartGeometry.points.length - 1));
    setHoverIndex(idx);
  };

  return (
    <div className="stream-chart-box" ref={containerRef} style={{ minHeight: height }}>
      {!chartGeometry ? (
        <div className="stream-chart-empty" style={{ height }}>
          <span>{emptyText}</span>
        </div>
      ) : (
        <div className="stream-svg-wrap">
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            onMouseMove={handleMouseMove}
            onMouseLeave={() => setHoverIndex(null)}
            role="img"
            aria-label="Real-time telemetry area chart"
          >
            <defs>
              <linearGradient id={`area-grad-${gradientId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={accentColor} stopOpacity="0.38" />
                <stop offset="100%" stopColor={accentColor} stopOpacity="0.02" />
              </linearGradient>
            </defs>

            {/* Horizontal Grid + Y Axis Labels */}
            {chartGeometry.yTicks.map((tick, i) => (
              <g key={`ytick-${i}`}>
                <line
                  x1={margin.left}
                  y1={tick.y}
                  x2={width - margin.right}
                  y2={tick.y}
                  stroke="#d6cfc0"
                  strokeDasharray="3 3"
                />
                <text
                  x={margin.left - 6}
                  y={tick.y + 3}
                  textAnchor="end"
                  fill="#625d52"
                  fontSize="10"
                >
                  {tick.value.toFixed(1)}
                </text>
              </g>
            ))}

            {/* X Axis Time Labels */}
            {chartGeometry.xTickIndices.map((idx) => {
              const pt = chartGeometry.points[idx];
              if (!pt) return null;
              return (
                <text
                  key={`xtick-${idx}`}
                  x={pt.x}
                  y={height - 6}
                  textAnchor={idx === 0 ? 'start' : idx === chartGeometry.points.length - 1 ? 'end' : 'middle'}
                  fill="#625d52"
                  fontSize="10"
                >
                  {pt.timeLabel}
                </text>
              );
            })}

            {/* Threshold Reference Lines */}
            {chartGeometry.refLines.map((line) => (
              <g key={line.id}>
                <line
                  x1={margin.left}
                  y1={line.y}
                  x2={width - margin.right}
                  y2={line.y}
                  stroke={line.color}
                  strokeWidth="1.3"
                  strokeDasharray="5 4"
                />
                {!compact && (
                  <text
                    x={width - margin.right - 4}
                    y={Math.max(margin.top + 10, line.y - 4)}
                    textAnchor="end"
                    fill={line.color}
                    fontSize="10"
                    fontWeight="600"
                  >
                    {line.label}: {line.value}
                  </text>
                )}
              </g>
            ))}

            {/* Area Gradient & Primary Line */}
            {chartGeometry.areaPath && (
              <path d={chartGeometry.areaPath} fill={`url(#area-grad-${gradientId})`} />
            )}
            <path
              d={chartGeometry.linePath}
              fill="none"
              stroke={accentColor}
              strokeWidth="2.2"
              strokeLinejoin="round"
              strokeLinecap="round"
            />

            {/* Moving Average Overlay */}
            {chartGeometry.maPath && (
              <path
                d={chartGeometry.maPath}
                fill="none"
                stroke={movingAvgColor}
                strokeWidth="1.6"
                strokeDasharray="4 3"
                strokeLinejoin="round"
              />
            )}

            {/* Latest Point Pulse Dot */}
            {chartGeometry.points.length > 0 && (() => {
              const last = chartGeometry.points[chartGeometry.points.length - 1];
              return (
                <g>
                  <circle cx={last.x} cy={last.y} r="5" fill={accentColor} fillOpacity="0.25" />
                  <circle cx={last.x} cy={last.y} r="3" fill={accentColor} stroke="#fcfbf7" strokeWidth="1.2" />
                </g>
              );
            })()}

            {/* Hover Crosshair */}
            {activePoint && (
              <g>
                <line
                  x1={activePoint.x}
                  y1={margin.top}
                  x2={activePoint.x}
                  y2={margin.top + plotHeight}
                  stroke="#1e1d19"
                  strokeDasharray="2 2"
                />
                <circle
                  cx={activePoint.x}
                  cy={activePoint.y}
                  r="4.5"
                  fill={accentColor}
                  stroke="#fff"
                  strokeWidth="1.5"
                />
                {showMovingAvg && (
                  <circle
                    cx={activePoint.x}
                    cy={activePoint.maY}
                    r="3.5"
                    fill={movingAvgColor}
                    stroke="#fff"
                    strokeWidth="1.2"
                  />
                )}
              </g>
            )}
          </svg>

          {activePoint && (
            <div
              className="stream-tooltip"
              style={{
                left: activePoint.x > width * 0.62 ? Math.max(8, activePoint.x - 168) : Math.min(width - 170, activePoint.x + 12),
                top: 10,
              }}
            >
              <div className="stream-tooltip-time">{activePoint.timeLabel} · {activePoint.deviceId}</div>
              <div className="stream-tooltip-row">
                <span className="dot" style={{ background: accentColor }} />
                <span>{activePoint.metric}:</span>
                <strong>{activePoint.value.toFixed(2)} {activePoint.unit}</strong>
              </div>
              {showMovingAvg && (
                <div className="stream-tooltip-row">
                  <span className="dot" style={{ background: movingAvgColor }} />
                  <span>Moving Avg:</span>
                  <strong>{activePoint.movingAvg.toFixed(2)} {activePoint.unit}</strong>
                </div>
              )}
              <div className="stream-tooltip-meta">
                Δ {activePoint.delta >= 0 ? '+' : ''}{activePoint.delta.toFixed(2)} · {activePoint.source}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
