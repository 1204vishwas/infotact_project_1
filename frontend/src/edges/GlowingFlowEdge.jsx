import React, { memo } from 'react';
import { EdgeLabelRenderer, getSmoothStepPath } from 'reactflow';
import { useCanvasActivityMeta, useEdgeActivity } from '../context/CanvasActivityContext';

function formatFlowValue(value, unit) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const rounded = Math.abs(n) >= 100 ? n.toFixed(1) : n.toFixed(2);
  const clean = rounded.replace(/\.00$/, '').replace(/(\.\d)0$/, '$1');
  return unit ? `${clean} ${unit}` : clean;
}

export const GlowingFlowEdge = memo(function GlowingFlowEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  style = {},
  markerEnd,
  selected,
}) {
  const activity = useEdgeActivity(id);
  const meta = useCanvasActivityMeta();

  const [edgePath, labelX, labelY] = getSmoothStepPath({
    sourceX,
    sourceY,
    sourcePosition,
    targetX,
    targetY,
    targetPosition,
    borderRadius: 16,
  });

  const isGlowing = Boolean(meta.fxEnabled && activity?.active);
  const isAlertEdge = Boolean(activity?.isAlert);
  const isArmed = Boolean(meta.ruleArmed);
  const toneClass = isAlertEdge ? 'tone-alert' : 'tone-data';
  const formattedVal = isGlowing ? formatFlowValue(activity?.value, activity?.unit) : null;
  const pulses = isGlowing && Array.isArray(activity?.pulses) ? activity.pulses : [];

  return (
    <g
      className={[
        'glowing-flow-edge-group',
        isArmed ? 'is-armed' : '',
        isGlowing ? 'is-glowing' : '',
        selected ? 'is-selected' : '',
        toneClass,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      {/* Wide transparent hit target for effortless edge selection */}
      <path
        d={edgePath}
        fill="none"
        stroke="transparent"
        strokeWidth={18}
        className="react-flow__edge-interaction"
      />

      {/* Base structural wire */}
      <path
        id={id}
        d={edgePath}
        fill="none"
        style={style}
        markerEnd={markerEnd}
        className="react-flow__edge-path flow-edge-base"
      />

      {/* Armed standby subtle current */}
      {isArmed && !isGlowing && (
        <path
          d={edgePath}
          fill="none"
          className="flow-edge-armed-current"
        />
      )}

      {/* Multi-layer neon glow halos when data passes through */}
      {isGlowing && (
        <>
          <path
            d={edgePath}
            fill="none"
            className={`flow-edge-halo ${toneClass}`}
          />
          <path
            d={edgePath}
            fill="none"
            className={`flow-edge-midglow ${toneClass}`}
          />
          <path
            d={edgePath}
            fill="none"
            className={`flow-edge-core ${toneClass}`}
          />
        </>
      )}

      {/* Traveling light packets along the exact smoothstep path */}
      {pulses.map((pulse) => (
        <g key={pulse.key} className="flow-packet-group">
          <circle r="7.5" className={`flow-packet-halo ${toneClass}`}>
            <animateMotion dur="0.62s" repeatCount="1" path={edgePath} fill="freeze" />
          </circle>
          <circle r="3.4" className={`flow-packet-core ${toneClass}`}>
            <animateMotion dur="0.62s" repeatCount="1" path={edgePath} fill="freeze" />
          </circle>
        </g>
      ))}

      {/* Midpoint live telemetry value badge */}
      {formattedVal && (
        <EdgeLabelRenderer>
          <div
            className={`flow-edge-badge ${toneClass}`}
            style={{
              transform: `translate(-50%, -50%) translate(${labelX}px, ${labelY}px)`,
            }}
          >
            <span className="flow-edge-badge-dot" />
            <span className="flow-edge-badge-val">{formattedVal}</span>
            {activity.count > 1 && (
              <span className="flow-edge-badge-count">×{activity.count}</span>
            )}
          </div>
        </EdgeLabelRenderer>
      )}
    </g>
  );
});

export default GlowingFlowEdge;
