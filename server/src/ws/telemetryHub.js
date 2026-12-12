import { randomUUID } from 'node:crypto';
import { Subject } from 'rxjs';
import { WebSocketServer, WebSocket } from 'ws';

const TELEMETRY_MESSAGE_TYPES = new Set(['telemetry', 'telemetry.ingest', 'telemetry.batch']);

function extractTelemetryPayload(message) {
  if (Array.isArray(message)) {
    return { isTelemetry: true, points: message, requestId: null };
  }
  if (!message || typeof message !== 'object') {
    return { isTelemetry: false, points: [], requestId: null };
  }

  const type = typeof message.type === 'string' ? message.type.trim() : '';
  const requestId = message.requestId ?? message.id ?? null;

  if (TELEMETRY_MESSAGE_TYPES.has(type)) {
    const candidate =
      message.payload?.points ??
      message.points ??
      message.payload ??
      message.data;
    const points = Array.isArray(candidate)
      ? candidate
      : (candidate && typeof candidate === 'object' ? [candidate] : []);
    return { isTelemetry: true, points, requestId };
  }

  // Also accept raw telemetry points without an explicit envelope `type`.
  if (!type && ('deviceId' in message || 'metadata' in message) && 'value' in message) {
    return { isTelemetry: true, points: [message], requestId };
  }

  return { isTelemetry: false, points: [], requestId };
}

/**
 * Minimal WebSocket fan-out and ingestion hub mounted on the same HTTP server as Express.
 * Clients authenticate with `?token=<jwt>`, stream incoming telemetry into the
 * rule engine, and receive telemetry batches, their own persisted alerts, and
 * global rule status changes.
 */
export function createTelemetryHub(server, {
  path = '/ws',
  getStatus = () => null,
  verifyToken = null,
  onTelemetry = null,
  maxPayload = 1024 * 1024,
} = {}) {
  const wss = new WebSocketServer({
    server,
    path,
    perMessageDeflate: false,
    maxPayload,
    clientTracking: false,
  });

  const clients = new Map();
  const telemetry$ = new Subject();
  let closed = false;

  const send = (socket, message) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    try {
      socket.send(JSON.stringify(message));
    } catch {
      // The close handler will remove broken sockets.
    }
  };

  /**
   * `ownerId` scopes a message to the connected user who owns the rule that
   * produced it. Messages without an owner (telemetry, rule status) fan out
   * to every authenticated client.
   */
  const broadcast = (type, payload, { ownerId = null } = {}) => {
    if (clients.size === 0) return 0;
    const frame = JSON.stringify({ type, payload, sentAt: new Date().toISOString() });
    const scope = ownerId != null ? String(ownerId) : null;
    let delivered = 0;

    for (const [socket, meta] of clients.entries()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      if (scope && meta.userId && meta.userId !== scope) continue;
      try {
        socket.send(frame);
        delivered += 1;
      } catch {
        // Ignore individual socket failures; heartbeat will clean them up.
      }
    }
    return delivered;
  };

  wss.on('connection', (socket, request) => {
    let user = null;

    if (verifyToken) {
      let token = null;
      try {
        const url = new URL(request?.url || '', 'http://localhost');
        token = url.searchParams.get('token');
      } catch {
        token = null;
      }
      user = token ? verifyToken(token) : null;
      if (!user) {
        try { socket.close(4001, 'Authentication required'); } catch {}
        return;
      }
    }

    const clientId = randomUUID();
    clients.set(socket, { clientId, userId: user?.id || null, alive: true });

    socket.on('pong', () => {
      const meta = clients.get(socket);
      if (meta) meta.alive = true;
    });

    socket.on('message', async (raw) => {
      let message;
      try {
        message = JSON.parse(raw.toString());
      } catch {
        send(socket, { type: 'error', payload: { error: 'Invalid JSON message' } });
        return;
      }

      if (message?.type === 'ping') {
        send(socket, { type: 'pong', payload: { serverTime: new Date().toISOString() } });
        return;
      }

      const extracted = extractTelemetryPayload(message);
      if (!extracted.isTelemetry) return;

      const { points, requestId } = extracted;
      if (points.length === 0) {
        send(socket, {
          type: 'error',
          payload: { error: 'Telemetry payload is empty', status: 400 },
          ...(requestId != null ? { requestId } : {}),
        });
        return;
      }

      if (onTelemetry) {
        try {
          const result = await onTelemetry(points, { clientId, user, socket, message });
          if (result && result.ok === false) {
            send(socket, {
              type: 'error',
              payload: {
                error: result.error || 'Failed to evaluate telemetry',
                status: result.status || 400,
              },
              ...(requestId != null ? { requestId } : {}),
            });
            return;
          }

          telemetry$.next({
            points,
            clientId,
            user,
            receivedAt: result?.receivedAt || new Date().toISOString(),
          });

          if (result !== undefined) {
            send(socket, {
              type: 'telemetry.ack',
              payload: result,
              ...(requestId != null ? { requestId } : {}),
            });
          }
        } catch (error) {
          send(socket, {
            type: 'error',
            payload: { error: error?.message || 'Failed to process telemetry', status: 500 },
            ...(requestId != null ? { requestId } : {}),
          });
        }
        return;
      }

      telemetry$.next({
        points,
        clientId,
        user,
        receivedAt: new Date().toISOString(),
      });
    });

    socket.on('close', () => clients.delete(socket));
    socket.on('error', () => clients.delete(socket));

    send(socket, {
      type: 'welcome',
      payload: {
        clientId,
        serverTime: new Date().toISOString(),
        user: user ? { id: user.id, name: user.name, email: user.email } : null,
        rule: getStatus(),
      },
    });
  });

  const heartbeat = setInterval(() => {
    for (const [socket, meta] of clients.entries()) {
      if (!meta.alive) {
        try { socket.terminate(); } catch {}
        clients.delete(socket);
        continue;
      }
      meta.alive = false;
      try { socket.ping(); } catch {}
    }
  }, 30000);
  heartbeat.unref?.();

  return {
    broadcast,
    clientCount: () => clients.size,
    telemetry$: telemetry$.asObservable(),
    close: () => new Promise((resolve) => {
      if (closed) return resolve();
      closed = true;
      clearInterval(heartbeat);
      try { telemetry$.complete(); } catch {}
      for (const socket of clients.keys()) {
        try { socket.close(1001, 'Server shutting down'); } catch {}
      }
      wss.close(() => resolve());
    }),
  };
}
