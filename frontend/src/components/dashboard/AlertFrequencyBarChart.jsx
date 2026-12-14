import { useEffect, useMemo, useRef, useState } from 'react';

const MARGIN = { top: 14, right: 16, bottom: 26, left: 36 };
const SEVERITY_COLORS = {
  critical: '#f43f5e',
  warning: '#f59e0b',
  info: '#38bdf8',
};

/**
 * Real-time SVG stacked bar chart tracking alert frequency over rolling time intervals.
 */
export function AlertFrequencyBarChart({
  buckets = [],
  height = 200,
  emptyText = 'No rule alerts triggered in the active window.',
}) {
  const containerRef = useRef(null);
  const [width, setWidth] = useState(420);
  const [hoverIdx, setHoverIdx] = useState(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;

    const updateWidth = () => {
      setWidth(Math.max(220, Math.floor(el.clientWidth)));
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

  const hasAlerts = useMemo(() => buckets.some((b) => b.total > 0), [buckets]);

  const geometry = useMemo(() => {
    if (!Array.isArray(buckets) || buckets.length === 0) return null;
    const plotW = Math.max(80, width - MARGIN.left - MARGIN.right);
    const plotH = Math.max(50, height - MARGIN.top - MARGIN.bottom);
    const maxTotal = Math.max(2, ...buckets.map((b) => b.total));
    const slotW = plotW / buckets.length;
    const barW = Math.max(6, Math.min(34, slotW * 0.62));

    const yTicks = [0, Math.ceil(maxTotal / 2), maxTotal].filter((v, i, arr) => arr.indexOf(v) === i);

    const bars = buckets.map((b, i) => {
      const x = MARGIN.left + i * slotW + (slotW - barW) / 2;
      const critH = (b.critical / maxTotal) * plotH;
      const warnH = (b.warning / maxTotal) * plotH;
      const infoH = (b.info / maxTotal) * plotH;
      const base = MARGIN.top + plotH;

      return {
        ...b,
        x,
        barW,
        segments: [
          { key: 'critical', y: base - critH, h: critH, color: SEVERITY_COLORS.critical },
          { key: 'warning', y: base - critH - warnH, h: warnH, color: SEVERITY_COLORS.warning },
          { key: 'info', y: base - critH - warnH - infoH, h: infoH, color: SEVERITY_COLORS.info },
        ].filter((s) => s.h > 0),
      };
    });

    return { plotW, plotH, maxTotal, yTicks, bars };
  }, [buckets, width, height]);

  const activeBucket = geometry && hoverIdx != null ? geometry.bars[hoverIdx] : null;

  return (
    <div className="stream-chart-box" ref={containerRef} style={{ minHeight: height }}>
      {!geometry ? null : !hasAlerts ? (
        <div className="stream-chart-empty" style={{ height }}>
          <span>{emptyText}</span>
        </div>
      ) : (
        <div className="stream-svg-wrap">
          <svg
            width={width}
            height={height}
            viewBox={`0 0 ${width} ${height}`}
            role="img"
            aria-label="Live alert frequency bar chart"
          >
            {geometry.yTicks.map((tick) => {
              const y = MARGIN.top + geometry.plotH - (tick / geometry.maxTotal) * geometry.plotH;
              return (
                <g key={`ab-y-${tick}`}>
                  <line
                    x1={MARGIN.left}
                    y1={y}
                    x2={width - MARGIN.right}
                    y2={y}
                    stroke="#1f2c47"
                    strokeDasharray="3 3"
                  />
                  <text x={MARGIN.left - 6} y={y + 3} textAnchor="end" fill="#8395b8" fontSize="10">
                    {tick}
                  </text>
                </g>
              );
            })}

            {geometry.bars.map((bar, idx) => (
              <g
                key={bar.startMs}
                onMouseEnter={() => setHoverIdx(idx)}
                onMouseLeave={() => setHoverIdx(null)}
              >
                <rect
                  x={bar.x - 4}
                  y={MARGIN.top}
                  width={bar.barW + 8}
                  height={geometry.plotH}
                  fill={hoverIdx === idx ? 'rgba(56, 189, 248, 0.08)' : 'transparent'}
                  rx="3"
                />
                {bar.segments.map((seg) => (
                  <rect
                    key={seg.key}
                    x={bar.x}
                    y={seg.y}
                    width={bar.barW}
                    height={seg.h}
                    fill={seg.color}
                    rx="2"
                  />
                ))}
                {(idx === 0 || idx === Math.floor(geometry.bars.length / 2) || idx === geometry.bars.length - 1) && (
                  <text
                    x={bar.x + bar.barW / 2}
                    y={height - 6}
                    textAnchor="middle"
                    fill="#8395b8"
                    fontSize="10"
                  >
                    {bar.label}
                  </text>
                )}
              </g>
            ))}
          </svg>

          {activeBucket && (
            <div
              className="stream-tooltip"
              style={{
                left: activeBucket.x > width * 0.62 ? Math.max(8, activeBucket.x - 140) : Math.min(width - 150, activeBucket.x + 12),
                top: 10,
              }}
            >
              <div className="stream-tooltip-time">{activeBucket.label}</div>
              <div className="stream-tooltip-row">
                <span className="dot" style={{ background: SEVERITY_COLORS.critical }} />
                <span>Critical:</span>
                <strong>{activeBucket.critical}</strong>
              </div>
              <div className="stream-tooltip-row">
                <span className="dot" style={{ background: SEVERITY_COLORS.warning }} />
                <span>Warning:</span>
                <strong>{activeBucket.warning}</strong>
              </div>
              <div className="stream-tooltip-row">
                <span className="dot" style={{ background: SEVERITY_COLORS.info }} />
                <span>Info:</span>
                <strong>{activeBucket.info}</strong>
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
