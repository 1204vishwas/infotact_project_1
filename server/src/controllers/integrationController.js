import { outboundService } from '../services/outboundService.js';

export async function listDeliveriesHandler(req, res) {
  try {
    const items = await outboundService.listDeliveries({
      ownerId: req.user?.id || null,
      channel: req.query.channel ? String(req.query.channel) : null,
      status: req.query.status ? String(req.query.status) : null,
      limit: req.query.limit,
    });
    return res.json({ items, count: items.length });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to list outbound deliveries', detail: error.message });
  }
}

export function listMockSmsHandler(req, res) {
  const items = outboundService.listMockSms({
    ownerId: req.user?.id || null,
    limit: req.query.limit,
  });
  return res.json({ items, count: items.length });
}

export function clearMockSmsHandler(req, res) {
  const cleared = outboundService.clearMockSms({ ownerId: req.user?.id || null });
  return res.json({ ok: true, cleared });
}

export function listMockEmailsHandler(req, res) {
  const items = outboundService.listMockEmails({
    ownerId: req.user?.id || null,
    limit: req.query.limit,
  });
  return res.json({ items, count: items.length });
}

export function receiveMockWebhookHandler(req, res) {
  const secret = req.query.secret ? String(req.query.secret) : (process.env.MOCK_WEBHOOK_SECRET || null);
  const receipt = outboundService.receiveMockWebhook({
    method: req.method,
    headers: req.headers,
    body: req.body,
    rawBody: typeof req.body === 'string' ? req.body : JSON.stringify(req.body ?? {}),
    secret,
  });
  return res.status(200).json({
    ok: true,
    receiptId: receipt.receiptId,
    deliveryId: receipt.deliveryId,
    signaturePresent: receipt.signaturePresent,
    signatureValid: receipt.signatureValid,
    receivedAt: receipt.receivedAt,
  });
}

export function listMockWebhooksHandler(req, res) {
  const items = outboundService.listMockWebhooks({ limit: req.query.limit });
  return res.json({ items, count: items.length });
}

export function clearMockWebhooksHandler(_req, res) {
  const cleared = outboundService.clearMockWebhooks();
  return res.json({ ok: true, cleared });
}

export async function testIntegrationHandler(req, res) {
  try {
    const body = req.body || {};
    const kind = String(body.kind || body.channel || 'webhook').trim().toLowerCase();
    const target = body.target ?? body.url ?? body.phone ?? body.email ?? null;
    const message = String(body.message || 'NexusFlow integration connectivity test');
    const severity = String(body.severity || 'info');

    const baseUrl = req.get('host') ? `${req.protocol}://${req.get('host')}` : undefined;

    const action = {
      id: `test-${Date.now()}`,
      nodeId: String(body.nodeId || 'test-trigger'),
      runtimeId: 'integration-test',
      graphId: null,
      ruleName: String(body.ruleName || 'Manual Integration Test'),
      ownerId: req.user?.id ? String(req.user.id) : null,
      kind,
      channel: kind,
      label: String(body.label || 'Integration Test'),
      target,
      message,
      severity,
      triggeredAt: new Date().toISOString(),
      payload: body.payload ?? {
        deviceId: 'test-device-01',
        metric: 'temperature',
        value: 92.5,
        unit: 'C',
        test: true,
      },
      integration: {
        method: body.method || 'POST',
        headers: body.headers || null,
        timeoutMs: body.timeoutMs ?? 5000,
        retries: body.retries ?? 0,
        cooldownMs: 0,
        hasSecret: Boolean(body.secret),
      },
      ...(body.secret ? { _outbound: { secret: String(body.secret) } } : {}),
    };

    const delivery = await outboundService.dispatch(action, { baseUrl });
    const ok = delivery.status === 'delivered' || delivery.status === 'skipped';
    return res.status(ok ? 200 : 502).json({ ok, delivery });
  } catch (error) {
    return res.status(400).json({ ok: false, error: error.message });
  }
}
