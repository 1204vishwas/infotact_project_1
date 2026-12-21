import { useEffect, useMemo, useRef, useState } from 'react';
import { computeNumericDomain, formatAxisTime } from '../../utils/streamDashboard';

const MARGIN = { top: 14, right: 16, bottom: 26, left: 46 };

/**
 * Chart.js-style high-frequency HTML5 Canvas 2D multi-series streaming line chart.
 * Supports toggleable series legends, HiDPI rendering, threshold overlays, and hover inspection.
 */
export function CanvasMultiStreamChart({
  series = [],
  thresholds = [],
  hiddenKeys = [],
  onToggleSeries,
  height = 240,
  emptyText = 'Connect to WebSocket or push telemetry to stream multiple devices.',
}) {
  const containerRef = useRef(null);
  const canvasRef = useRef(null);
  const [width, setWidth] = useState(520);
  const [hoverInfo, setHoverInfo] = useState(null);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return undefined;

    const updateWidth = () => {
      setWidth(Math.max(240, Math.floor(el.clientWidth)));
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

  const visibleSeries = useMemo(
    () => series.filter((s) => !hiddenKeys.includes(s.key) && s.points.length > 0),
    [series, hiddenKeys]
  );

  const bounds = useMemo(() => {
    const allValues = visibleSeries.flatMap((s) => s.points.map((p) => p.value));
    const allTimes = visibleSeries.flatMap((s) => s.points.map((p) => p.timestampMs));
    if (allValues.length === 0 || allTimes.length === 0) return null;

    const [yMin, yMax] = computeNumericDomain(
      allValues,
      thresholds.map((t) => t.value)
    );
    let xMin = Math.min(...allTimes);
    let xMax = Math.max(...allTimes);
    if (xMin === xMax) {
      xMin -= 1000;
      xMax += 1000;
    }
    return { yMin, yMax, xMin, xMax };
  }, [visibleSeries, thresholds]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return undefined;

    const rafId = requestAnimationFrame(() => {
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.floor(width * dpr);
      canvas.height = Math.floor(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, width, height);

      if (!bounds || visibleSeries.length === 0) return;

      const plotW = Math.max(80, width - MARGIN.left - MARGIN.right);
      const plotH = Math.max(60, height - MARGIN.top - MARGIN.bottom);
      const ySpan = bounds.yMax - bounds.yMin || 1;
      const xSpan = bounds.xMax - bounds.xMin || 1;

      const xFor = (ts) => MARGIN.left + ((ts - bounds.xMin) / xSpan) * plotW;
      const yFor = (val) => MARGIN.top + plotH - ((val - bounds.yMin) / ySpan) * plotH;

      // Grid lines + Y ticks
      ctx.font = '10px "IBM Plex Mono", ui-monospace, monospace';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      const ticks = 4;

      for (let i = 0; i <= ticks; i += 1) {
        const val = bounds.yMin + (ySpan * i) / ticks;
        const y = yFor(val);
        ctx.save();
        ctx.strokeStyle = '#d6cfc0';
        ctx.setLineDash([3, 3]);
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(width - MARGIN.right, y);
        ctx.stroke();
        ctx.restore();

        ctx.fillStyle = '#625d52';
        ctx.fillText(val.toFixed(1), MARGIN.left - 6, y);
      }

      // X axis time labels
      ctx.textAlign = 'center';
      ctx.textBaseline = 'top';
      [0, 0.5, 1].forEach((ratio, idx) => {
        const ts = bounds.xMin + xSpan * ratio;
        const x = MARGIN.left + plotW * ratio;
        ctx.textAlign = idx === 0 ? 'left' : idx === 2 ? 'right' : 'center';
        ctx.fillStyle = '#625d52';
        ctx.fillText(formatAxisTime(ts), x, height - MARGIN.bottom + 8);
      });

      // Threshold overlay lines
      for (const th of thresholds) {
        const y = yFor(th.value);
        if (y < MARGIN.top || y > MARGIN.top + plotH) continue;
        ctx.save();
        ctx.strokeStyle = th.color || '#b91c1c';
        ctx.lineWidth = 1.2;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(MARGIN.left, y);
        ctx.lineTo(width - MARGIN.right, y);
        ctx.stroke();
        ctx.restore();
      }

      // Series lines + soft area under first series
      visibleSeries.forEach((entry, sIdx) => {
        const pts = entry.points;
        if (pts.length === 0) return;

        ctx.save();
        ctx.strokeStyle = entry.color;
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.lineCap = 'round';
        ctx.beginPath();

        pts.forEach((pt, i) => {
          const x = xFor(pt.timestampMs);
          const y = yFor(pt.value);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        });
        ctx.stroke();

        if (sIdx === 0 && pts.length > 1) {
          const lastX = xFor(pts[pts.length - 1].timestampMs);
          const firstX = xFor(pts[0].timestampMs);
          const baseY = MARGIN.top + plotH;
          const grad = ctx.createLinearGradient(0, MARGIN.top, 0, baseY);
          grad.addColorStop(0, `${entry.color}33`);
          grad.addColorStop(1, `${entry.color}02`);
          ctx.lineTo(lastX, baseY);
          ctx.lineTo(firstX, baseY);
          ctx.closePath();
          ctx.fillStyle = grad;
          ctx.fill();
        }

        // Latest sample marker
        const lastPt = pts[pts.length - 1];
        const lx = xFor(lastPt.timestampMs);
        const ly = yFor(lastPt.value);
        ctx.fillStyle = entry.color;
        ctx.beginPath();
        ctx.arc(lx, ly, 3.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.restore();
      });

      // Hover crosshair
      if (hoverInfo) {
        const hx = Math.min(width - MARGIN.right, Math.max(MARGIN.left, hoverInfo.x));
        ctx.save();
        ctx.strokeStyle = '#1e1d19';
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(hx, MARGIN.top);
        ctx.lineTo(hx, MARGIN.top + plotH);
        ctx.stroke();
        ctx.restore();
      }
    });

    return () => cancelAnimationFrame(rafId);
  }, [width, height, bounds, visibleSeries, thresholds, hoverInfo]);

  const handleMouseMove = (event) => {
    if (!bounds || visibleSeries.length === 0) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const plotW = Math.max(80, width - MARGIN.left - MARGIN.right);
    const ratio = Math.min(1, Math.max(0, (x - MARGIN.left) / plotW));
    const targetTs = bounds.xMin + ratio * (bounds.xMax - bounds.xMin);

    const rows = visibleSeries.map((s) => {
      let closest = s.points[0];
      let bestDist = Math.abs(closest.timestampMs - targetTs);
      for (let i = 1; i < s.points.length; i += 1) {
        const dist = Math.abs(s.points[i].timestampMs - targetTs);
        if (dist < bestDist) {
          bestDist = dist;
          closest = s.points[i];
        }
      }
      return {
        key: s.key,
        label: s.label,
        color: s.color,
        value: closest.value,
        unit: closest.unit,
        timestampMs: closest.timestampMs,
      };
    });

    setHoverInfo({
      x,
      timeLabel: formatAxisTime(targetTs),
      rows,
    });
  };

  return (
    <div className="canvas-chart-shell">
      {series.length > 0 && (
        <div className="stream-legend">
          {series.map((s) => {
            const hidden = hiddenKeys.includes(s.key);
            return (
              <button
                key={s.key}
                type="button"
                aria-pressed={!hidden}
                className={`stream-legend-pill ${hidden ? 'muted' : ''}`}
                onClick={() => onToggleSeries?.(s.key)}
                title={hidden ? `Show ${s.label}` : `Hide ${s.label}`}
              >
                <span className="dot" style={{ background: hidden ? '#a8a092' : s.color }} />
                <span>{s.label}</span>
                <strong>{Number(s.latestValue).toFixed(1)}{s.unit ? ` ${s.unit}` : ''}</strong>
              </button>
            );
          })}
        </div>
      )}

      <div className="stream-chart-box" ref={containerRef} style={{ minHeight: height }}>
        {!bounds || visibleSeries.length === 0 ? (
          <div className="stream-chart-empty" style={{ height }}>
            <span>{emptyText}</span>
          </div>
        ) : (
          <div className="stream-svg-wrap">
            <canvas
              ref={canvasRef}
              onMouseMove={handleMouseMove}
              onMouseLeave={() => setHoverInfo(null)}
              aria-label="Multi-stream live telemetry canvas chart"
            />
            {hoverInfo && (
              <div
                className="stream-tooltip"
                style={{
                  left: hoverInfo.x > width * 0.62 ? Math.max(8, hoverInfo.x - 190) : Math.min(width - 195, hoverInfo.x + 12),
                  top: 10,
                }}
              >
                <div className="stream-tooltip-time">{hoverInfo.timeLabel}</div>
                {hoverInfo.rows.map((row) => (
                  <div className="stream-tooltip-row" key={row.key}>
                    <span className="dot" style={{ background: row.color }} />
                    <span>{row.label}:</span>
                    <strong>{row.value.toFixed(2)} {row.unit}</strong>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
