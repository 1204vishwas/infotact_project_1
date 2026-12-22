export function LiveSimulatorBar({
  running,
  waveform,
  intervalMs,
  baseline,
  amplitude,
  tickCount,
  onToggle,
  onChangeWaveform,
  onChangeInterval,
  onChangeBaseline,
  onChangeAmplitude,
  onPulseOnce,
}) {
  return (
    <div className={`ide-sim-bar ${running ? 'running' : ''}`} role="region" aria-label="In-browser live simulator">
      <div className="ide-sim-left">
        <button
          type="button"
          aria-pressed={running}
          className={`ide-sim-toggle ${running ? 'active' : ''}`}
          onClick={onToggle}
          title={running ? 'Stop continuous browser simulation' : 'Start continuous browser simulation (no backend needed)'}
        >
          <span className={`sim-dot ${running ? 'live' : ''}`} />
          {running ? 'Stop Sim' : 'Live Sim'}
        </button>
        <button
          type="button"
          className="ide-sim-pulse"
          onClick={onPulseOnce}
          title="Emit a single synthetic telemetry event"
        >
          +1 Event
        </button>
        <span className="ide-sim-ticks">{tickCount} sent</span>
      </div>

      <div className="ide-sim-controls">
        <label>
          <span>Wave</span>
          <select value={waveform} onChange={(e) => onChangeWaveform(e.target.value)}>
            <option value="sine">Sine</option>
            <option value="spike">Spike</option>
            <option value="ramp">Ramp</option>
            <option value="step">Step</option>
          </select>
        </label>
        <label>
          <span>Speed</span>
          <select value={intervalMs} onChange={(e) => onChangeInterval(Number(e.target.value))}>
            <option value={400}>2.5/s</option>
            <option value={800}>1.25/s</option>
            <option value={1200}>0.8/s</option>
            <option value={2000}>0.5/s</option>
          </select>
        </label>
        <label className="ide-sim-num">
          <span>Base</span>
          <input
            type="number"
            value={baseline}
            onChange={(e) => onChangeBaseline(Number(e.target.value) || 0)}
          />
        </label>
        <label className="ide-sim-num">
          <span>Amp</span>
          <input
            type="number"
            value={amplitude}
            min={0}
            onChange={(e) => onChangeAmplitude(Math.max(0, Number(e.target.value) || 0))}
          />
        </label>
      </div>
    </div>
  );
}

export default LiveSimulatorBar;
