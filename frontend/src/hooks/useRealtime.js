import { useCallback, useEffect, useRef, useState } from 'react';
import { mergeAlerts, resolveWsUrl, withToken } from '../utils/realtime';
import { appendRollingPoints } from '../utils/streamDashboard';

const MAX_ALERTS = 80;
const MAX_POINTS = 240;

export function useRealtime(token) {
  const [status, setStatus] = useState(token ? 'connecting' : 'offline');
  const [alerts, setAlerts] = useState([]);
  const [telemetry, setTelemetry] = useState([]);
  const [telemetrySeries, setTelemetrySeries] = useState([]);
  const [ruleStatus, setRuleStatus] = useState(null);
  const [lastError, setLastError] = useState(null);
  const [lastAck, setLastAck] = useState(null);
  const [streamMeta, setStreamMeta] = useState({
    batchesReceived: 0,
    pointsReceived: 0,
    lastMessageAt: null,
    transport: 'websocket',
  });

  const socketRef = useRef(null);
  const reconnectTimerRef = useRef(null);
  const attemptsRef = useRef(0);
  const subscribersRef = useRef(new Map());

  const emitToSubscribers = useCallback((type, payload, rawMessage) => {
    const typeListeners = subscribersRef.current.get(type);
    if (typeListeners) {
      for (const listener of typeListeners) {
        try {
          listener(payload, rawMessage);
        } catch {
          // Keep stream healthy if a subscriber throws.
        }
      }
    }
    const wildcardListeners = subscribersRef.current.get('*');
    if (wildcardListeners) {
      for (const listener of wildcardListeners) {
        try {
          listener(payload, rawMessage);
        } catch {
          // Keep stream healthy if a wildcard subscriber throws.
        }
      }
    }
  }, []);

  const ingestTelemetryBatch = useCallback(
    (points, { transport = 'websocket', receivedAt = new Date().toISOString() } = {}) => {
      const list = Array.isArray(points) ? points : [points];
      if (list.length === 0) return;

      setTelemetry((previous) => [...list.slice(-MAX_POINTS).reverse(), ...previous].slice(0, MAX_POINTS));
      setTelemetrySeries((previous) => appendRollingPoints(previous, list, MAX_POINTS));
      setStreamMeta((prev) => ({
        batchesReceived: prev.batchesReceived + 1,
        pointsReceived: prev.pointsReceived + list.length,
        lastMessageAt: receivedAt,
        transport,
      }));
      emitToSubscribers('telemetry', { points: list, transport, receivedAt }, { type: 'telemetry', payload: { points: list, transport, receivedAt } });
    },
    [emitToSubscribers]
  );

  const ingestAlert = useCallback(
    (alert) => {
      if (!alert) return;
      setAlerts((previous) => mergeAlerts([alert], previous, MAX_ALERTS));
      emitToSubscribers('alert', alert, { type: 'alert', payload: alert });
    },
    [emitToSubscribers]
  );

  useEffect(() => {
    if (!token) {
      setStatus('offline');
      return undefined;
    }

    let stopped = false;

    const connect = () => {
      if (stopped) return;
      setStatus(attemptsRef.current === 0 ? 'connecting' : 'reconnecting');

      let socket;
      try {
        socket = new WebSocket(withToken(resolveWsUrl(), token));
      } catch (error) {
        setLastError(error.message);
        setStatus('offline');
        return;
      }
      socketRef.current = socket;

      socket.onopen = () => {
        if (stopped) return;
        attemptsRef.current = 0;
        setStatus('live');
        setLastError(null);
      };

      socket.onmessage = (event) => {
        if (stopped) return;
        let message;
        try {
          message = JSON.parse(event.data);
        } catch {
          return;
        }

        if (message.type === 'welcome') {
          if (message.payload?.rule) setRuleStatus(message.payload.rule);
          emitToSubscribers('welcome', message.payload, message);
          return;
        }

        if (message.type === 'alert') {
          ingestAlert(message.payload);
          return;
        }

        if (message.type === 'alert.delivery') {
          const deliveryPayload = message.payload;
          if (deliveryPayload?.delivery) {
            setAlerts((previous) =>
              previous.map((item) => {
                const sameId =
                  (deliveryPayload._id && item._id && String(item._id) === String(deliveryPayload._id)) ||
                  (deliveryPayload.alertId && item.id && String(item.id) === String(deliveryPayload.alertId));
                return sameId ? { ...item, delivery: deliveryPayload.delivery } : item;
              })
            );
            emitToSubscribers('alert.delivery', deliveryPayload, message);
          }
          return;
        }

        if (message.type === 'telemetry') {
          const points = Array.isArray(message.payload?.points) ? message.payload.points : [];
          if (points.length > 0) {
            ingestTelemetryBatch(points, {
              transport: message.payload?.transport || 'websocket',
              receivedAt: message.payload?.receivedAt || message.sentAt || new Date().toISOString(),
            });
          }
          return;
        }

        if (message.type === 'rule.status') {
          setRuleStatus(message.payload);
          emitToSubscribers('rule.status', message.payload, message);
          return;
        }

        if (message.type === 'flow.trace') {
          if (message.payload) {
            emitToSubscribers('flow.trace', message.payload, message);
          }
          return;
        }

        if (message.type === 'telemetry.ack') {
          setLastAck(message.payload);
          setLastError(null);
          emitToSubscribers('telemetry.ack', message.payload, message);
          return;
        }

        if (message.type === 'error') {
          setLastError(message.payload?.error || 'WebSocket error');
          emitToSubscribers('error', message.payload, message);
        }
      };

      socket.onerror = () => {
        if (!stopped) setLastError('WebSocket connection error');
      };

      socket.onclose = () => {
        socketRef.current = null;
        if (stopped) return;
        setStatus('offline');
        const delay = Math.min(1000 * 2 ** attemptsRef.current, 10000);
        attemptsRef.current += 1;
        reconnectTimerRef.current = setTimeout(connect, delay);
      };
    };

    connect();

    const pingTimer = setInterval(() => {
      const socket = socketRef.current;
      if (socket && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify({ type: 'ping' }));
      }
    }, 25000);

    return () => {
      stopped = true;
      clearInterval(pingTimer);
      if (reconnectTimerRef.current) clearTimeout(reconnectTimerRef.current);
      const socket = socketRef.current;
      if (socket) {
        socket.onclose = null;
        socket.close();
      }
      socketRef.current = null;
    };
  }, [token, emitToSubscribers, ingestAlert, ingestTelemetryBatch]);

  const subscribe = useCallback((type, listener) => {
    if (typeof listener !== 'function') return () => {};
    const channel = String(type || '*');
    if (!subscribersRef.current.has(channel)) {
      subscribersRef.current.set(channel, new Set());
    }
    const set = subscribersRef.current.get(channel);
    set.add(listener);
    return () => {
      set.delete(listener);
      if (set.size === 0) {
        subscribersRef.current.delete(channel);
      }
    };
  }, []);

  const clearAlerts = useCallback(() => setAlerts([]), []);
  const clearTelemetry = useCallback(() => {
    setTelemetry([]);
    setTelemetrySeries([]);
  }, []);

  const sendTelemetry = useCallback((payload, requestId = null) => {
    const socket = socketRef.current;
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return false;
    }
    socket.send(
      JSON.stringify({
        type: 'telemetry',
        payload,
        ...(requestId != null ? { requestId } : {}),
      })
    );
    return true;
  }, []);

  const wsUrl = resolveWsUrl();

  return {
    status,
    alerts,
    telemetry,
    telemetrySeries,
    ruleStatus,
    lastError,
    lastAck,
    streamMeta,
    subscribe,
    ingestTelemetryBatch,
    ingestAlert,
    clearAlerts,
    clearTelemetry,
    sendTelemetry,
    wsUrl,
  };
}
