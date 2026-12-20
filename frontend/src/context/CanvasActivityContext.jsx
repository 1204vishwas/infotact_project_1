import { createContext, useContext, useEffect, useMemo, useSyncExternalStore } from 'react';

const DEFAULT_EDGE_TTL_MS = 1150;
const DEFAULT_NODE_TTL_MS = 1150;
const ALERT_NODE_TTL_MS = 1650;
const PULSE_TAIL_MS = 700;

function createCanvasActivityStore() {
  const edgeMap = new Map();
  const nodeMap = new Map();
  const edgeListeners = new Map();
  const nodeListeners = new Map();
  const metaListeners = new Set();
  const waveTimers = new Set();

  let sweepTimer = null;
  let globalPulseSeq = 0;

  let debugFocus = null;
  const debugListeners = new Set();

  let meta = {
    ruleArmed: false,
    fxEnabled: true,
    totalPulses: 0,
    activeEdgeCount: 0,
    activeNodeCount: 0,
    lastPulseAt: null,
  };

  const notifyDebug = () => {
    for (const listener of debugListeners) listener();
  };

  const notifyMeta = () => {
    for (const listener of metaListeners) listener();
  };

  const notifyEdge = (edgeId) => {
    const set = edgeListeners.get(edgeId);
    if (!set) return;
    for (const listener of set) listener();
  };

  const notifyNode = (nodeId) => {
    const set = nodeListeners.get(nodeId);
    if (!set) return;
    for (const listener of set) listener();
  };

  const recomputeCounts = () => {
    let activeEdgeCount = 0;
    for (const entry of edgeMap.values()) {
      if (entry.active) activeEdgeCount += 1;
    }
    let activeNodeCount = 0;
    for (const entry of nodeMap.values()) {
      if (entry.active) activeNodeCount += 1;
    }
    if (
      meta.activeEdgeCount !== activeEdgeCount ||
      meta.activeNodeCount !== activeNodeCount
    ) {
      meta = { ...meta, activeEdgeCount, activeNodeCount };
      notifyMeta();
    }
  };

  const scheduleSweep = () => {
    if (sweepTimer) return;
    sweepTimer = setTimeout(() => {
      sweepTimer = null;
      const now = Date.now();
      let hasRemaining = false;

      for (const [edgeId, entry] of edgeMap.entries()) {
        if (!entry.active) continue;
        if (now >= entry.expiresAt) {
          edgeMap.set(edgeId, {
            ...entry,
            active: false,
            pulses: [],
          });
          notifyEdge(edgeId);
        } else {
          const freshPulses = entry.pulses.filter((p) => now - p.at < PULSE_TAIL_MS);
          if (freshPulses.length !== entry.pulses.length) {
            edgeMap.set(edgeId, { ...entry, pulses: freshPulses });
            notifyEdge(edgeId);
          }
          hasRemaining = true;
        }
      }

      for (const [nodeId, entry] of nodeMap.entries()) {
        if (!entry.active) continue;
        if (now >= entry.expiresAt) {
          nodeMap.set(nodeId, {
            ...entry,
            active: false,
          });
          notifyNode(nodeId);
        } else {
          hasRemaining = true;
        }
      }

      recomputeCounts();
      if (hasRemaining) {
        scheduleSweep();
      }
    }, 120);
  };

  const pulseEdge = (edgeId, info = {}) => {
    if (!edgeId || !meta.fxEnabled) return;
    const now = Date.now();
    globalPulseSeq += 1;
    const prev = edgeMap.get(edgeId);
    const freshPulses = (prev?.pulses || []).filter((p) => now - p.at < PULSE_TAIL_MS).slice(-3);
    freshPulses.push({ key: globalPulseSeq, at: now });

    const next = {
      active: true,
      pulseSeq: globalPulseSeq,
      pulses: freshPulses,
      count: info.count ?? 1,
      totalCount: (prev?.totalCount || 0) + (info.count ?? 1),
      value: info.value ?? prev?.value ?? null,
      metric: info.metric ?? prev?.metric ?? null,
      unit: info.unit ?? prev?.unit ?? null,
      isAlert: Boolean(info.isAlert),
      lastAt: now,
      expiresAt: now + (info.ttlMs ?? DEFAULT_EDGE_TTL_MS),
    };
    edgeMap.set(edgeId, next);
    meta = {
      ...meta,
      totalPulses: meta.totalPulses + (info.count ?? 1),
      lastPulseAt: now,
    };
    notifyEdge(edgeId);
    recomputeCounts();
    notifyMeta();
    scheduleSweep();
  };

  const pulseNode = (nodeId, info = {}) => {
    if (!nodeId || !meta.fxEnabled) return;
    const now = Date.now();
    globalPulseSeq += 1;
    const prev = nodeMap.get(nodeId);
    const status = info.status || 'active';
    const ttl =
      info.ttlMs ??
      (status === 'alert' ? ALERT_NODE_TTL_MS : DEFAULT_NODE_TTL_MS);

    const next = {
      active: true,
      status,
      severity: info.severity ?? prev?.severity ?? null,
      pulseSeq: globalPulseSeq,
      count: info.count ?? 1,
      totalCount: (prev?.totalCount || 0) + (info.count ?? 1),
      value: info.value ?? prev?.value ?? null,
      metric: info.metric ?? prev?.metric ?? null,
      unit: info.unit ?? prev?.unit ?? null,
      lastAt: now,
      expiresAt: now + ttl,
    };
    nodeMap.set(nodeId, next);
    notifyNode(nodeId);
    recomputeCounts();
    scheduleSweep();
  };

  const playWaves = (waves = []) => {
    if (!meta.fxEnabled || !Array.isArray(waves) || waves.length === 0) return;

    for (const wave of waves) {
      const trigger = () => {
        for (const n of wave.nodes || []) {
          pulseNode(n.nodeId, n);
        }
        for (const e of wave.edges || []) {
          pulseEdge(e.edgeId, e);
        }
      };

      if (!wave.delayMs || wave.delayMs <= 0) {
        trigger();
      } else {
        const timer = setTimeout(() => {
          waveTimers.delete(timer);
          trigger();
        }, wave.delayMs);
        waveTimers.add(timer);
      }
    }
  };

  const clear = ({ resetCounts = false } = {}) => {
    for (const timer of waveTimers) clearTimeout(timer);
    waveTimers.clear();
    if (sweepTimer) {
      clearTimeout(sweepTimer);
      sweepTimer = null;
    }
    const edgeIds = [...edgeMap.keys()];
    const nodeIds = [...nodeMap.keys()];
    if (resetCounts) {
      edgeMap.clear();
      nodeMap.clear();
      meta = { ...meta, totalPulses: 0, activeEdgeCount: 0, activeNodeCount: 0, lastPulseAt: null };
    } else {
      for (const id of edgeIds) {
        const entry = edgeMap.get(id);
        if (entry?.active) edgeMap.set(id, { ...entry, active: false, pulses: [] });
      }
      for (const id of nodeIds) {
        const entry = nodeMap.get(id);
        if (entry?.active) nodeMap.set(id, { ...entry, active: false });
      }
      meta = { ...meta, activeEdgeCount: 0, activeNodeCount: 0 };
    }
    for (const id of edgeIds) notifyEdge(id);
    for (const id of nodeIds) notifyNode(id);
    notifyMeta();
  };

  const setRuleArmed = (ruleArmed) => {
    const nextArmed = Boolean(ruleArmed);
    if (meta.ruleArmed !== nextArmed) {
      meta = { ...meta, ruleArmed: nextArmed };
      notifyMeta();
    }
  };

  const setFxEnabled = (fxEnabled) => {
    const nextEnabled = Boolean(fxEnabled);
    if (meta.fxEnabled !== nextEnabled) {
      meta = { ...meta, fxEnabled: nextEnabled };
      if (!nextEnabled) clear();
      notifyMeta();
    }
  };

  const setDebugFocus = (nextFocus) => {
    debugFocus = nextFocus || null;
    notifyDebug();
  };

  return {
    pulseEdge,
    pulseNode,
    playWaves,
    clear,
    setRuleArmed,
    setFxEnabled,
    setDebugFocus,
    getDebugFocusSnapshot: () => debugFocus,
    subscribeDebug: (listener) => {
      debugListeners.add(listener);
      return () => debugListeners.delete(listener);
    },
    getEdgeSnapshot: (edgeId) => edgeMap.get(edgeId) || null,
    getNodeSnapshot: (nodeId) => nodeMap.get(nodeId) || null,
    getMetaSnapshot: () => meta,
    subscribeEdge: (edgeId, listener) => {
      if (!edgeListeners.has(edgeId)) edgeListeners.set(edgeId, new Set());
      edgeListeners.get(edgeId).add(listener);
      return () => {
        const set = edgeListeners.get(edgeId);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) edgeListeners.delete(edgeId);
      };
    },
    subscribeNode: (nodeId, listener) => {
      if (!nodeListeners.has(nodeId)) nodeListeners.set(nodeId, new Set());
      nodeListeners.get(nodeId).add(listener);
      return () => {
        const set = nodeListeners.get(nodeId);
        if (!set) return;
        set.delete(listener);
        if (set.size === 0) nodeListeners.delete(nodeId);
      };
    },
    subscribeMeta: (listener) => {
      metaListeners.add(listener);
      return () => metaListeners.delete(listener);
    },
  };
}

const CanvasActivityContext = createContext(null);

export function CanvasActivityProvider({ children, ruleArmed = false }) {
  const store = useMemo(() => createCanvasActivityStore(), []);

  useEffect(() => {
    store.setRuleArmed(ruleArmed);
  }, [store, ruleArmed]);

  useEffect(() => () => store.clear({ resetCounts: true }), [store]);

  return (
    <CanvasActivityContext.Provider value={store}>
      {children}
    </CanvasActivityContext.Provider>
  );
}

export function useCanvasActivityActions() {
  return useContext(CanvasActivityContext);
}

export function useEdgeActivity(edgeId) {
  const store = useContext(CanvasActivityContext);
  return useSyncExternalStore(
    (cb) => (store && edgeId ? store.subscribeEdge(edgeId, cb) : () => {}),
    () => (store && edgeId ? store.getEdgeSnapshot(edgeId) : null),
    () => null
  );
}

export function useNodeActivity(nodeId) {
  const store = useContext(CanvasActivityContext);
  return useSyncExternalStore(
    (cb) => (store && nodeId ? store.subscribeNode(nodeId, cb) : () => {}),
    () => (store && nodeId ? store.getNodeSnapshot(nodeId) : null),
    () => null
  );
}

export function useNodeDebugFocus(nodeId) {
  const store = useContext(CanvasActivityContext);
  const focus = useSyncExternalStore(
    (cb) => (store ? store.subscribeDebug(cb) : () => {}),
    () => (store ? store.getDebugFocusSnapshot() : null),
    () => null
  );
  return focus && focus.nodeId === nodeId ? focus : null;
}

export function useCanvasActivityMeta() {
  const store = useContext(CanvasActivityContext);
  return useSyncExternalStore(
    (cb) => (store ? store.subscribeMeta(cb) : () => {}),
    () =>
      store
        ? store.getMetaSnapshot()
        : {
            ruleArmed: false,
            fxEnabled: true,
            totalPulses: 0,
            activeEdgeCount: 0,
            activeNodeCount: 0,
            lastPulseAt: null,
          },
    () => ({
      ruleArmed: false,
      fxEnabled: true,
      totalPulses: 0,
      activeEdgeCount: 0,
      activeNodeCount: 0,
      lastPulseAt: null,
    })
  );
}
