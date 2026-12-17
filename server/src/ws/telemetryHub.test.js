import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { createTelemetryHub } from './telemetryHub.js';
import { ruleEngine } from '../services/ruleEngine.js';
import { eventBus } from '../services/eventBus.js';
import { initAlertService } from '../services/alertService.js';
import { initFlowTraceService } from '../services/flowTraceService.js';
import { signToken, verifyToken } from '../services/authService.js';
import { evaluateLiveTelemetry } from '../services/telemetryProcessor.js';

function waitForMessage(socket, predicate, timeoutMs = 4000) {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('message', onMessage);
      socket.off('error', onError);
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('Timed out waiting for WebSocket message'));
    }, timeoutMs);
    const onMessage = (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (predicate(msg)) {
        cleanup();
        resolve(msg);
      }
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    socket.on('message', onMessage);
    socket.on('error', onError);
  });
}

async function connectWs(url) {
  const socket = new WebSocket(url);
  const welcomePromise = waitForMessage(socket, (m) => m.type === 'welcome');
  await new Promise((resolve, reject) => {
    socket.once('open', resolve);
    socket.once('error', reject);
  });
  const welcome = await welcomePromise;
  return { socket, welcome };
}

function buildMovingAverageThresholdGraph({ id, deviceId, windowSize = 3, threshold = 80 }) {
  return {
    version: 2,
    nodes: [
      {
        id: `${id}-src`,
        type: 'dataSource',
        position: { x: 0, y: 0 },
        data: { label: 'Turbine Sensor', deviceId, metric: 'temperature', unit: 'C' },
      },
      {
        id: `${id}-ma`,
        type: 'mathOperation',
        position: { x: 200, y: 0 },
        data: { label: 'Moving Avg', kind: 'movingAverage', windowSize },
      },
      {
        id: `${id}-th`,
        type: 'mathOperation',
        position: { x: 400, y: 0 },
        data: { label: 'Threshold', kind: 'threshold', operator: '>', threshold, field: 'value' },
      },
      {
        id: `${id}-act`,
        type: 'actionTrigger',
        position: { x: 600, y: 0 },
        data: {
          label: 'Overheat Alert',
          kind: 'alert',
          channel: 'alert',
          message: '{deviceId} avg={value} > {threshold}',
        },
      },
    ],
    edges: [
      { id: `${id}-e1`, source: `${id}-src`, target: `${id}-ma` },
      { id: `${id}-e2`, source: `${id}-ma`, target: `${id}-th` },
      { id: `${id}-e3`, source: `${id}-th`, target: `${id}-act` },
    ],
  };
}

async function setupServer({ withEvaluator = true } = {}) {
  const server = http.createServer();
  const hub = createTelemetryHub(server, {
    getStatus: () => ruleEngine.getStatus(),
    verifyToken,
    onTelemetry: withEvaluator
      ? (points) => evaluateLiveTelemetry(points, { defaultSource: 'websocket', transport: 'websocket' })
      : null,
  });

  const stopAlertService = initAlertService();
  const stopFlowTraceService = initFlowTraceService({ flushMs: 5 });
  const onTelemetryBus = (payload) => hub.broadcast('telemetry', payload);
  const onAlertBus = (alert) => hub.broadcast('alert', alert, { ownerId: alert.ownerId });
  const onFlowTraceBus = (payload) => hub.broadcast('flow.trace', payload, { ownerId: payload.ownerId });
  const onStatusBus = (status) => hub.broadcast('rule.status', status);

  eventBus.on('telemetry', onTelemetryBus);
  eventBus.on('alert', onAlertBus);
  eventBus.on('flow.trace', onFlowTraceBus);
  eventBus.on('rule.status', onStatusBus);

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const wsBase = `ws://127.0.0.1:${port}/ws`;

  const teardown = async () => {
    ruleEngine.stopAll({ emit: false });
    stopAlertService();
    stopFlowTraceService();
    eventBus.off('telemetry', onTelemetryBus);
    eventBus.off('alert', onAlertBus);
    eventBus.off('flow.trace', onFlowTraceBus);
    eventBus.off('rule.status', onStatusBus);
    await hub.close();
    await new Promise((resolve) => server.close(resolve));
  };

  return { hub, wsBase, teardown };
}

test('incoming WebSocket telemetry evaluates stateful RxJS pipelines in memory and scopes alerts to rule owner', async () => {
  const { wsBase, teardown } = await setupServer();
  const user1 = { _id: 'user-1', email: 'op1@nexusflow.io', name: 'Operator 1' };
  const user2 = { _id: 'user-2', email: 'op2@nexusflow.io', name: 'Operator 2' };
  const token1 = signToken(user1);
  const token2 = signToken(user2);

  let client1;
  let client2;

  try {
    ruleEngine.activate(
      buildMovingAverageThresholdGraph({ id: 'ma', deviceId: 'turbine-01', windowSize: 3, threshold: 80 }),
      { graphId: 'g-ma', name: 'Turbine Moving Avg', ownerId: user1._id, ownerEmail: user1.email }
    );

    ({ socket: client1 } = await connectWs(`${wsBase}?token=${encodeURIComponent(token1)}`));
    ({ socket: client2 } = await connectWs(`${wsBase}?token=${encodeURIComponent(token2)}`));

    const user2Alerts = [];
    client2.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === 'alert') user2Alerts.push(msg.payload);
      } catch {}
    });

    // First two points keep the 3-sample moving average <= 80 (70, then (70+80)/2 = 75)
    const ack1Promise = waitForMessage(client1, (m) => m.type === 'telemetry.ack' && m.requestId === 'req-1');
    const tel1Promise = waitForMessage(client1, (m) => m.type === 'telemetry');
    client1.send(JSON.stringify({
      type: 'telemetry',
      requestId: 'req-1',
      payload: [
        { deviceId: 'turbine-01', metric: 'temperature', value: 70, unit: 'C' },
        { deviceId: 'turbine-01', metric: 'temperature', value: 80, unit: 'C' },
      ],
    }));

    const ack1 = await ack1Promise;
    assert.equal(ack1.payload.accepted, 2);
    assert.equal(ack1.payload.evaluated, 2);
    assert.equal(ack1.payload.activeRules, 1);

    const tel1 = await tel1Promise;
    assert.equal(tel1.payload.points.length, 2);
    assert.equal(tel1.payload.transport, 'websocket');

    // Third point pushes 3-sample average to (70 + 80 + 105) / 3 = 85 > 80 -> fires alert in memory!
    const alertPromise = waitForMessage(client1, (m) => m.type === 'alert');
    const ack2Promise = waitForMessage(client1, (m) => m.type === 'telemetry.ack' && m.requestId === 'req-2');
    client1.send(JSON.stringify({
      type: 'telemetry',
      requestId: 'req-2',
      payload: { deviceId: 'turbine-01', metric: 'temperature', value: 105, unit: 'C' },
    }));

    const [ack2, alertFrame] = await Promise.all([ack2Promise, alertPromise]);
    assert.equal(ack2.payload.accepted, 1);
    assert.equal(alertFrame.payload.ruleName, 'Turbine Moving Avg');
    assert.equal(alertFrame.payload.ownerId, 'user-1');
    assert.equal(alertFrame.payload.message, 'turbine-01 avg=85.00 > 80');
    assert.equal(alertFrame.payload.persisted, false);

    // Owner isolation: user-2 should receive telemetry broadcasts, not user-1's rule alerts.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(user2Alerts.length, 0);
  } finally {
    try { client1?.close(); } catch {}
    try { client2?.close(); } catch {}
    await teardown();
  }
});

test('supports raw telemetry packets, validation errors, and direct RxJS connectStream(hub.telemetry$)', async () => {
  const { hub, wsBase, teardown } = await setupServer({ withEvaluator: false });
  const token = signToken({ _id: 'stream-user', email: 'stream@nexusflow.io', name: 'Stream User' });
  const alerts = [];
  const onAlert = (a) => alerts.push(a);
  ruleEngine.on('alert', onAlert);

  const streamSub = ruleEngine.connectStream(hub.telemetry$);
  let client;

  try {
    ruleEngine.activate(
      buildMovingAverageThresholdGraph({ id: 'direct', deviceId: 'pump-02', windowSize: 1, threshold: 50 }),
      { graphId: 'g-direct', name: 'Pump Stream Rule', ownerId: 'stream-user' }
    );

    ({ socket: client } = await connectWs(`${wsBase}?token=${encodeURIComponent(token)}`));

    // Raw telemetry object without envelope `type`
    const alertPromise = new Promise((resolve) => {
      const check = () => {
        if (alerts.length > 0) return resolve(alerts[0]);
        setTimeout(check, 10);
      };
      check();
    });

    client.send(JSON.stringify({ deviceId: 'pump-02', metric: 'temperature', value: 65, unit: 'C' }));
    const alert = await alertPromise;
    assert.equal(alert.ruleName, 'Pump Stream Rule');
    assert.equal(alert.payload.value, 65);

    // Empty telemetry envelope returns WebSocket error frame
    const errPromise = waitForMessage(client, (m) => m.type === 'error' && m.requestId === 'bad-1');
    client.send(JSON.stringify({ type: 'telemetry', requestId: 'bad-1', payload: [] }));
    const errMsg = await errPromise;
    assert.match(errMsg.payload.error, /empty/i);
  } finally {
    streamSub.unsubscribe();
    ruleEngine.off('alert', onAlert);
    try { client?.close(); } catch {}
    await teardown();
  }
});

test('rejects unauthenticated WebSocket connections and reports invalid telemetry points', async () => {
  const { wsBase, teardown } = await setupServer();
  const token = signToken({ _id: 'valid-user', email: 'valid@nexusflow.io', name: 'Valid' });
  let authed;

  try {
    await new Promise((resolve) => {
      const unauth = new WebSocket(`${wsBase}?token=not-a-valid-jwt`);
      unauth.on('close', (code) => {
        assert.equal(code, 4001);
        resolve();
      });
    });

    ({ socket: authed } = await connectWs(`${wsBase}?token=${encodeURIComponent(token)}`));
    const errPromise = waitForMessage(authed, (m) => m.type === 'error' && m.requestId === 'bad-pt');
    authed.send(JSON.stringify({
      type: 'telemetry',
      requestId: 'bad-pt',
      payload: { deviceId: 'd1', metric: 'temp', value: 'not-a-number' },
    }));
    const errMsg = await errPromise;
    assert.match(errMsg.payload.error, /No valid telemetry points/i);
  } finally {
    try { authed?.close(); } catch {}
    await teardown();
  }
});

test('broadcasts coalesced flow.trace frames with traversed nodes and edges', async () => {
  const { wsBase, teardown } = await setupServer();
  const user = { _id: 'trace-user', email: 'trace@nexusflow.io', name: 'Trace User' };
  const token = signToken(user);
  let client;

  try {
    ruleEngine.activate(
      buildMovingAverageThresholdGraph({ id: 'flow', deviceId: 'turbine-99', windowSize: 1, threshold: 80 }),
      { graphId: 'g-flow', name: 'Flow Rule', ownerId: user._id, ownerEmail: user.email }
    );

    ({ socket: client } = await connectWs(`${wsBase}?token=${encodeURIComponent(token)}`));
    const flowPromise = waitForMessage(client, (m) => m.type === 'flow.trace');

    client.send(JSON.stringify({
      type: 'telemetry',
      payload: { deviceId: 'turbine-99', metric: 'temperature', value: 95, unit: 'C' },
    }));

    const flowFrame = await flowPromise;
    assert.equal(flowFrame.payload.graphId, 'g-flow');
    const edgeIds = flowFrame.payload.edges.map((e) => e.edgeId);
    assert.deepEqual(edgeIds, ['flow-e1', 'flow-e2', 'flow-e3']);
  } finally {
    try { client?.close(); } catch {}
    await teardown();
  }
});
