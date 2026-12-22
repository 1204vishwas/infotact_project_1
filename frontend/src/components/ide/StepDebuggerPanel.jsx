import { useEffect } from 'react';

function formatJsonCompact(value) {
  if (value === null) return 'null (dropped / filtered)';
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function StepDebuggerPanel({
  trace,
  stepIndex,
  playing,
  onStepChange,
  onTogglePlay,
  onReset,
  onRunTrace,
  onSelectNode,
}) {
  const steps = Array.isArray(trace?.steps) ? trace.steps : [];
  const current = steps[stepIndex] || null;
  const maxIdx = Math.max(0, steps.length - 1);

  useEffect(() => {
    if (!playing || steps.length === 0) return undefined;
    const timer = setTimeout(() => {
      if (stepIndex < steps.length - 1) {
        onStepChange(stepIndex + 1);
      } else {
        onTogglePlay(false);
      }
    }, 680);
    return () => clearTimeout(timer);
  }, [playing, stepIndex, steps.length, onStepChange, onTogglePlay]);

  if (steps.length === 0) {
    return (
      <div className="panel-empty ide-debug-empty">
        <p>No execution trace captured yet.</p>
        <p>Click <strong>Simulate</strong> or launch a trace below to step through every hop on the canvas with live Input → Output snapshots.</p>
        <button type="button" className="primary" onClick={onRunTrace}>
          ▶ Capture Debug Trace
        </button>
      </div>
    );
  }

  const totalActions = trace?.actions?.length || 0;
  const filteredCount = steps.filter((s) => s.status === 'filtered').length;
  const errorCount = steps.filter((s) => s.status === 'error').length;

  return (
    <div className="ide-debug-panel">
      <div className="ide-debug-controls">
        <button
          type="button"
          onClick={() => onStepChange(Math.max(0, stepIndex - 1))}
          disabled={stepIndex <= 0}
          title="Previous step"
          aria-label="Previous step"
        >
          ⏮
        </button>
        <button
          type="button"
          aria-pressed={playing}
          className={playing ? 'danger' : 'primary'}
          onClick={() => {
            if (!playing && stepIndex >= maxIdx) onStepChange(0);
            onTogglePlay(!playing);
          }}
          title={playing ? 'Pause auto-step' : 'Auto-step through execution'}
        >
          {playing ? '⏸ Pause' : '▶ Play'}
        </button>
        <button
          type="button"
          onClick={() => onStepChange(Math.min(maxIdx, stepIndex + 1))}
          disabled={stepIndex >= maxIdx}
          title="Next step"
          aria-label="Next step"
        >
          ⏭
        </button>
        <button type="button" onClick={onReset} title="Clear trace & highlights" aria-label="Reset debug trace">
          ↺
        </button>
        <span className="ide-debug-counter">
          Step <strong>{stepIndex + 1}</strong> / {steps.length}
        </span>
      </div>

      <div className="ide-debug-scrubber">
        <input
          type="range"
          min={0}
          max={maxIdx}
          value={stepIndex}
          onChange={(e) => onStepChange(Number(e.target.value))}
          aria-label="Execution step scrubber"
        />
        <div className="ide-debug-summary">
          <span className="dbg-pill passed">{steps.length} hops</span>
          <span className="dbg-pill filtered">{filteredCount} filtered</span>
          <span className="dbg-pill alert">{totalActions} alerts</span>
          {errorCount > 0 && <span className="dbg-pill error">{errorCount} errors</span>}
        </div>
      </div>

      {current && (
        <div className={`ide-debug-card status-${current.status}`}>
          <div className="ide-debug-card-head">
            <button
              type="button"
              className="ide-debug-node-link"
              onClick={() => onSelectNode?.(current.nodeId)}
              title="Inspect this node"
            >
              {current.nodeLabel} <small>#{current.nodeId}</small>
            </button>
            <span className={`dbg-status-badge status-${current.status}`}>
              {current.status.toUpperCase()}
            </span>
          </div>
          <div className="ide-debug-meta">
            <span>Event #{current.eventIndex + 1}</span>
            <span>{current.engine}</span>
            <span>{current.durationMs.toFixed(3)} ms</span>
          </div>
          <div className="ide-debug-note">{current.note}</div>

          <div className="ide-debug-io">
            <div>
              <div className="ide-debug-io-label">Input Payload</div>
              <pre>{formatJsonCompact(current.input)}</pre>
            </div>
            <div>
              <div className="ide-debug-io-label">Output Payload</div>
              <pre className={current.output === null ? 'dropped' : ''}>
                {formatJsonCompact(current.output)}
              </pre>
            </div>
          </div>
        </div>
      )}

      <div className="ide-debug-timeline" role="list" aria-label="Execution timeline">
        {steps.map((s) => (
          <button
            key={s.stepIndex}
            type="button"
            role="listitem"
            className={`ide-debug-step-row ${s.stepIndex === stepIndex ? 'current' : ''} status-${s.status}`}
            onClick={() => onStepChange(s.stepIndex)}
          >
            <span className="step-num">{s.stepIndex + 1}</span>
            <span className="step-label">{s.nodeLabel}</span>
            <span className={`step-dot status-${s.status}`} />
            <span className="step-evt">e{s.eventIndex + 1}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

export default StepDebuggerPanel;
