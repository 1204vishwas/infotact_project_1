import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import express from 'express';
import {
  outboundService,
  parseCustomHeaders,
  resolveWebhookUrl,
  signWebhookPayload,
  verifyWebhookSignature,
} from './outboundService.js';
import { ruleEngine } from './ruleEngine.js';
import { initAlertService } from './alertService.js';
import { eventBus } from './eventBus.js';
import { integrationRouter } from '../routes/integrations.js';
import { signToken } from './authService.js';

function listenServer(server) {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ port, url: `http://127.0.0.1:${port}` });
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => server.close(resolve));
}

test('parseCustomHeaders and HMAC signing helpers work safely', () => {
  const headers = parseCustomHeaders('{"X-Api-Key":"secret-123","Host":"evil.com","Authorization":"Bearer tok"}');
  assert.deepEqual(headers, {
    'X-Api-Key': 'secret-123',
    Authorization: 'Bearer tok',
  });

  const body = JSON.stringify({ hello: 'world' });
  const sig = signWebhookPayload(body, 'my-secret');
  assert.ok(sig.startsWith('sha256='));
  assert.deepEqual(verifyWebhookSignature(body, sig, 'my-secret'), { checked: true, valid: true });
  assert.deepEqual(verifyWebhookSignature(body, 'sha256=deadbeef', 'my-secret'), { checked: true, valid: false });

  assert.throws(() => resolveWebhookUrl('ftp://example.com/hook'), /Unsupported webhook protocol/);
  assert.throws(() => resolveWebhookUrl(''), /required/);
});

test('dispatches HTTP webhook with HMAC signature and custom headers', async () => {
  outboundService.resetMemoryStores();
  const received = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const rawBody = Buffer.concat(chunks).toString('utf8');
      received.push({
        method: req.method,
        headers: req.headers,
        rawBody,
        body: JSON.parse(rawBody),
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ accepted: true }));
    });
  });

  const { url } = await listenServer(server);
  try {
    const delivery = await outboundService.dispatch({
      id: 'alert-1',
      nodeId: 'action-hook',
      runtimeId: 'rt-1',
      ruleName: 'Overheat Hook',
      ownerId: 'user-1',
      kind: 'webhook',
      target: `${url}/hooks/alert`,
      message: 'turbine-01 temperature=95.00',
      severity: 'critical',
      payload: { deviceId: 'turbine-01', metric: 'temperature', value: 95 },
      integration: {
        method: 'PUT',
        headers: '{"X-Custom-Source":"nexus-test"}',
        retries: 0,
        timeoutMs: 3000,
      },
      _outbound: {
        secret: 'top-secret-key',
      },
    });

    assert.equal(delivery.status, 'delivered');
    assert.equal(delivery.httpStatus, 200);
    assert.equal(delivery.method, 'PUT');
    assert.equal(delivery.attempts, 1);
    assert.equal(received.length, 1);
    assert.equal(received[0].method, 'PUT');
    assert.equal(received[0].headers['x-custom-source'], 'nexus-test');
    assert.equal(received[0].headers['x-nexusflow-event'], 'rule.alert');
    assert.equal(received[0].body.message, 'turbine-01 temperature=95.00');
    assert.equal(received[0].body.data.value, 95);

    const check = verifyWebhookSignature(
      received[0].rawBody,
      received[0].headers['x-nexusflow-signature'],
      'top-secret-key'
    );
    assert.equal(check.valid, true);
  } finally {
    await closeServer(server);
  }
});

test('retries transient 5xx webhook errors and handles final failures', async () => {
  outboundService.resetMemoryStores();
  let calls = 0;
  const server = http.createServer((_req, res) => {
    calls += 1;
    if (calls === 1) {
      res.writeHead(503);
      res.end('Service unavailable');
      return;
    }
    res.writeHead(202);
    res.end('ok');
  });

  const { url } = await listenServer(server);
  try {
    const recovered = await outboundService.dispatch({
      id: 'alert-retry',
      nodeId: 'act-retry',
      kind: 'webhook',
      target: url,
      message: 'retry test',
      integration: { retries: 2, retryDelayMs: 20, timeoutMs: 2000 },
    });

    assert.equal(recovered.status, 'delivered');
    assert.equal(recovered.httpStatus, 202);
    assert.equal(recovered.attempts, 2);
    assert.equal(calls, 2);

    const badProtocol = await outboundService.dispatch({
      id: 'alert-bad',
      nodeId: 'act-bad',
      kind: 'webhook',
      target: 'ftp://invalid.local/hook',
      message: 'bad url',
    });
    assert.equal(badProtocol.status, 'failed');
    assert.match(badProtocol.error, /Unsupported webhook protocol/);
  } finally {
    await closeServer(server);
  }
});

test('enforces per-node cooldown throttling and dispatches mock SMS & email', async () => {
  outboundService.resetMemoryStores();

  const first = await outboundService.dispatch({
    id: 'sms-1',
    nodeId: 'act-sms',
    runtimeId: 'rt-cool',
    ownerId: 'user-cool',
    kind: 'sms',
    target: '+15550101234',
    message: 'Boiler temp high: 105C',
    integration: { cooldownMs: 5000 },
  });
  assert.equal(first.status, 'delivered');
  assert.ok(first.messageId.startsWith('SM'));

  const throttled = await outboundService.dispatch({
    id: 'sms-2',
    nodeId: 'act-sms',
    runtimeId: 'rt-cool',
    ownerId: 'user-cool',
    kind: 'sms',
    target: '+15550101234',
    message: 'Boiler temp high: 106C',
    integration: { cooldownMs: 5000 },
  });
  assert.equal(throttled.status, 'throttled');
  assert.match(throttled.error, /cooldown/);

  const smsInbox = outboundService.listMockSms({ ownerId: 'user-cool' });
  assert.equal(smsInbox.length, 1);
  assert.equal(smsInbox[0].to, '+15550101234');

  const failedSms = await outboundService.dispatch({
    id: 'sms-fail',
    nodeId: 'act-sms-fail',
    kind: 'sms',
    target: '+10000000999',
    message: 'Should fail',
  });
  assert.equal(failedSms.status, 'failed');

  const emailDelivery = await outboundService.dispatch({
    id: 'email-1',
    nodeId: 'act-email',
    ownerId: 'user-cool',
    kind: 'email',
    target: 'ops@nexusflow.io',
    message: 'Pump offline',
  });
  assert.equal(emailDelivery.status, 'delivered');
  assert.ok(emailDelivery.messageId.startsWith('MSG-'));
});

test('end-to-end ruleEngine -> alertService -> outboundService triggers webhook & mock SMS without leaking secret', async () => {
  outboundService.resetMemoryStores();
  const webhookHits = [];
  const hookServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      webhookHits.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      res.writeHead(200);
      res.end('ok');
    });
  });

  const { url } = await listenServer(hookServer);
  const stopAlerts = initAlertService();
  const emittedAlerts = [];
  const emittedDeliveries = [];
  const onAlert = (a) => emittedAlerts.push(a);
  const onDelivery = (d) => emittedDeliveries.push(d);
  eventBus.on('alert', onAlert);
  eventBus.on('alert.delivery', onDelivery);

  try {
    const graph = {
      version: 2,
      nodes: [
        {
          id: 'src-1',
          type: 'dataSource',
          position: { x: 0, y: 0 },
          data: { deviceId: 'turbine-9', metric: 'temperature', unit: 'C' },
        },
        {
          id: 'th-1',
          type: 'mathOperation',
          position: { x: 200, y: 0 },
          data: { kind: 'threshold', operator: '>', threshold: 80 },
        },
        {
          id: 'act-hook',
          type: 'actionTrigger',
          position: { x: 400, y: -50 },
          data: {
            label: 'Pager Webhook',
            kind: 'webhook',
            target: `${url}/webhook`,
            secret: 'never-leak-this-secret',
            message: '{deviceId} {metric}={value}',
          },
        },
        {
          id: 'act-sms',
          type: 'actionTrigger',
          position: { x: 400, y: 50 },
          data: {
            label: 'On-Call SMS',
            kind: 'sms',
            target: '+15559876543',
            message: 'SMS: {deviceId} at {value}',
          },
        },
      ],
      edges: [
        { id: 'e1', source: 'src-1', target: 'th-1' },
        { id: 'e2', source: 'th-1', target: 'act-hook' },
        { id: 'e3', source: 'th-1', target: 'act-sms' },
      ],
    };

    const act = ruleEngine.activate(graph, {
      graphId: 'g-e2e',
      name: 'E2E Outbound Rule',
      ownerId: 'owner-e2e',
    });
    assert.equal(act.activated, true);

    // Below threshold: should not trigger outbound actions
    ruleEngine.push({ deviceId: 'turbine-9', metric: 'temperature', value: 70 });
    // Above threshold: triggers both webhook and SMS
    ruleEngine.push({ deviceId: 'turbine-9', metric: 'temperature', value: 98.5 });

    // Wait briefly for async HTTP + SMS dispatch
    for (let i = 0; i < 40 && emittedDeliveries.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 25));
    }

    assert.equal(emittedAlerts.length, 2);
    assert.equal(emittedDeliveries.length, 2);
    assert.equal(webhookHits.length, 1);
    assert.equal(webhookHits[0].message, 'turbine-9 temperature=98.50');

    // Secret must never be exposed in emitted alert events
    const serializedAlerts = JSON.stringify(emittedAlerts);
    assert.equal(serializedAlerts.includes('never-leak-this-secret'), false);

    const smsList = outboundService.listMockSms({ ownerId: 'owner-e2e' });
    assert.equal(smsList.length, 1);
    assert.equal(smsList[0].message, 'SMS: turbine-9 at 98.50');
  } finally {
    eventBus.off('alert', onAlert);
    eventBus.off('alert.delivery', onDelivery);
    stopAlerts();
    ruleEngine.stopAll({ emit: false });
    await closeServer(hookServer);
  }
});

test('Express /api/integrations routes support built-in mock webhook sink, test dispatch, and inbox queries', async () => {
  outboundService.resetMemoryStores();
  const app = express();
  app.use(express.json());
  app.use('/api/integrations', integrationRouter);

  const server = http.createServer(app);
  const { url } = await listenServer(server);
  const token = signToken({ id: 'api-user-1', email: 'api@nexusflow.io', name: 'API User' });
  const authHeaders = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token}`,
  };

  try {
    // 1. Test dispatching to built-in mock-webhook sink via /api/integrations/test
    const testRes = await fetch(`${url}/api/integrations/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'webhook',
        target: '/api/integrations/mock-webhook',
        message: 'Built-in sink check',
        secret: 'sink-secret',
      }),
    });
    assert.equal(testRes.status, 200);
    const testJson = await testRes.json();
    assert.equal(testJson.ok, true);
    assert.equal(testJson.delivery.status, 'delivered');
    assert.equal(testJson.delivery.httpStatus, 200);

    // 2. Query mock-webhook receipts
    const sinkRes = await fetch(`${url}/api/integrations/mock-webhook`, { headers: authHeaders });
    assert.equal(sinkRes.status, 200);
    const sinkJson = await sinkRes.json();
    assert.equal(sinkJson.count, 1);
    assert.equal(sinkJson.items[0].signaturePresent, true);
    assert.equal(sinkJson.items[0].body.message, 'Built-in sink check');

    // 3. Test mock SMS via /api/integrations/test and read /api/integrations/sms
    const smsRes = await fetch(`${url}/api/integrations/test`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        kind: 'sms',
        target: '+15552223333',
        message: 'API test SMS',
      }),
    });
    assert.equal(smsRes.status, 200);

    const smsInboxRes = await fetch(`${url}/api/integrations/sms`, { headers: authHeaders });
    const smsInboxJson = await smsInboxRes.json();
    assert.equal(smsInboxJson.count, 1);
    assert.equal(smsInboxJson.items[0].to, '+15552223333');

    // 4. Query deliveries log
    const delivRes = await fetch(`${url}/api/integrations/deliveries`, { headers: authHeaders });
    const delivJson = await delivRes.json();
    assert.equal(delivJson.count, 2);
  } finally {
    await closeServer(server);
  }
});
