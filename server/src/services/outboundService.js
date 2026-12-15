import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import mongoose from 'mongoose';
import { config } from '../config/env.js';
import { OutboundDelivery } from '../models/OutboundDelivery.js';

const MAX_IN_MEMORY_ITEMS = 250;
const DEFAULT_TIMEOUT_MS = 5000;
const DEFAULT_RETRIES = 1;
const DEFAULT_RETRY_DELAY_MS = 250;

function pushBounded(list, item, max = MAX_IN_MEMORY_ITEMS) {
  list.unshift(item);
  if (list.length > max) {
    list.length = max;
  }
}

function clampNumber(value, min, max, fallback) {
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(n, min), max);
}

function normalizeMethod(method) {
  const upper = String(method || 'POST').trim().toUpperCase();
  return ['POST', 'PUT', 'PATCH'].includes(upper) ? upper : 'POST';
}

export function parseCustomHeaders(rawHeaders) {
  if (!rawHeaders) return {};
  let obj = rawHeaders;
  if (typeof rawHeaders === 'string') {
    const trimmed = rawHeaders.trim();
    if (!trimmed) return {};
    try {
      obj = JSON.parse(trimmed);
    } catch {
      return {};
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return {};

  const safeHeaders = {};
  for (const [key, val] of Object.entries(obj)) {
    const cleanKey = String(key).trim();
    if (!cleanKey) continue;
    // Prevent spoofing hop-by-hop or content-length headers
    if (['host', 'content-length', 'connection'].includes(cleanKey.toLowerCase())) continue;
    if (val === undefined || val === null) continue;
    safeHeaders[cleanKey] = String(val);
  }
  return safeHeaders;
}

export function signWebhookPayload(rawBody, secret) {
  if (!secret) return null;
  const digest = createHmac('sha256', String(secret)).update(String(rawBody)).digest('hex');
  return `sha256=${digest}`;
}

export function verifyWebhookSignature(rawBody, signatureHeader, secret) {
  if (!secret) return { checked: false, valid: null };
  if (!signatureHeader || typeof signatureHeader !== 'string') {
    return { checked: true, valid: false };
  }
  const expected = signWebhookPayload(rawBody, secret);
  const actualBuf = Buffer.from(signatureHeader.trim());
  const expectedBuf = Buffer.from(expected);
  if (actualBuf.length !== expectedBuf.length) {
    return { checked: true, valid: false };
  }
  return { checked: true, valid: timingSafeEqual(actualBuf, expectedBuf) };
}

export function resolveWebhookUrl(target, { baseUrl = `http://127.0.0.1:${config.port}` } = {}) {
  const raw = String(target || '').trim();
  if (!raw) {
    throw new Error('Webhook target URL is required');
  }
  const candidate = raw.startsWith('/') ? `${baseUrl.replace(/\/$/, '')}${raw}` : raw;
  let parsed;
  try {
    parsed = new URL(candidate);
  } catch {
    throw new Error(`Invalid webhook URL: "${raw}"`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported webhook protocol "${parsed.protocol}"; only http and https are allowed`);
  }
  return parsed.toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function buildWebhookPayload(action, deliveryId) {
  return {
    event: 'rule.alert',
    deliveryId,
    alertId: action?.id || action?._id || null,
    ruleName: action?.ruleName || action?.label || 'Rule',
    graphId: action?.graphId || null,
    runtimeId: action?.runtimeId || null,
    nodeId: action?.nodeId || 'unknown',
    channel: action?.channel || action?.kind || 'webhook',
    severity: action?.severity || 'warning',
    message: action?.message || '',
    triggeredAt: action?.triggeredAt || new Date().toISOString(),
    data: action?.payload ?? null,
  };
}

class OutboundIntegrationService {
  constructor() {
    this.deliveries = [];
    this.mockSmsInbox = [];
    this.mockEmailOutbox = [];
    this.mockWebhookReceipts = [];
    this.cooldownMap = new Map();
    this.fetchImpl = globalThis.fetch;
  }

  setFetch(fetchFn) {
    this.fetchImpl = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
  }

  resetMemoryStores() {
    this.deliveries.length = 0;
    this.mockSmsInbox.length = 0;
    this.mockEmailOutbox.length = 0;
    this.mockWebhookReceipts.length = 0;
    this.cooldownMap.clear();
  }

  _checkCooldown(action, configMeta) {
    const cooldownMs = clampNumber(configMeta?.cooldownMs, 0, 86_400_000, 0);
    if (cooldownMs <= 0) return { throttled: false, cooldownMs: 0 };

    const key = `${action?.runtimeId || 'global'}:${action?.nodeId || 'node'}:${action?.kind || 'alert'}:${action?.target || ''}`;
    const now = Date.now();
    const last = this.cooldownMap.get(key) || 0;
    if (now - last < cooldownMs) {
      return {
        throttled: true,
        cooldownMs,
        retryAfterMs: cooldownMs - (now - last),
      };
    }
    this.cooldownMap.set(key, now);
    return { throttled: false, cooldownMs };
  }

  async _recordDelivery(record) {
    pushBounded(this.deliveries, record, MAX_IN_MEMORY_ITEMS);

    if (mongoose.connection.readyState === 1) {
      try {
        await OutboundDelivery.create({
          ...record,
          dispatchedAt: new Date(record.dispatchedAt),
        });
      } catch (err) {
        console.error('[outbound] Failed to persist delivery log:', err.message);
      }
    }

    return record;
  }

  async _dispatchWebhook(action, cfg, deliveryId) {
    const startedAt = Date.now();
    const method = normalizeMethod(cfg.method);
    const timeoutMs = clampNumber(cfg.timeoutMs, 200, 30_000, DEFAULT_TIMEOUT_MS);
    const maxRetries = clampNumber(cfg.retries, 0, 5, DEFAULT_RETRIES);
    const retryDelayMs = clampNumber(cfg.retryDelayMs, 10, 5000, DEFAULT_RETRY_DELAY_MS);
    const url = resolveWebhookUrl(action?.target, { baseUrl: cfg.baseUrl });

    const payload = buildWebhookPayload(action, deliveryId);
    const rawBody = JSON.stringify(payload);
    const customHeaders = parseCustomHeaders(cfg.headers);
    const signature = signWebhookPayload(rawBody, cfg.secret);

    const headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'NexusFlow-Webhook/1.0',
      'X-NexusFlow-Event': 'rule.alert',
      'X-NexusFlow-Delivery': deliveryId,
      ...customHeaders,
      ...(signature ? { 'X-NexusFlow-Signature': signature } : {}),
    };

    if (typeof this.fetchImpl !== 'function') {
      throw new Error('Global fetch is unavailable in this Node.js runtime');
    }

    let attempts = 0;
    let lastError = null;
    let lastStatus = null;
    let responsePreview = null;

    while (attempts <= maxRetries) {
      attempts += 1;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const res = await this.fetchImpl(url, {
          method,
          headers,
          body: rawBody,
          signal: controller.signal,
        });
        clearTimeout(timer);

        lastStatus = res.status;
        const text = await res.text().catch(() => '');
        responsePreview = text ? text.slice(0, 300) : null;

        if (res.ok) {
          return {
            status: 'delivered',
            target: url,
            method,
            httpStatus: res.status,
            attempts,
            latencyMs: Date.now() - startedAt,
            responsePreview,
            error: null,
            metadata: { signed: Boolean(signature) },
          };
        }

        lastError = `HTTP ${res.status}${responsePreview ? `: ${responsePreview}` : ''}`;
        // Retry only on 429 or 5xx responses
        const retryable = res.status === 429 || res.status >= 500;
        if (!retryable || attempts > maxRetries) {
          break;
        }
      } catch (err) {
        clearTimeout(timer);
        lastError = err.name === 'AbortError'
          ? `Webhook timed out after ${timeoutMs}ms`
          : (err.message || 'Network request failed');
        if (attempts > maxRetries) {
          break;
        }
      }

      await sleep(retryDelayMs * attempts);
    }

    return {
      status: 'failed',
      target: url,
      method,
      httpStatus: lastStatus,
      attempts,
      latencyMs: Date.now() - startedAt,
      responsePreview,
      error: lastError || 'Webhook delivery failed',
      metadata: { signed: Boolean(signature) },
    };
  }

  async _dispatchMockSms(action, cfg, deliveryId) {
    const startedAt = Date.now();
    const to = String(action?.target || '').trim();
    if (!to) {
      return {
        status: 'failed',
        target: null,
        attempts: 1,
        latencyMs: Date.now() - startedAt,
        error: 'SMS recipient phone number is required',
        messageId: null,
      };
    }

    const message = String(action?.message || '');
    const messageId = `SM${randomBytes(12).toString('hex')}`;
    const segments = Math.max(1, Math.ceil(message.length / 160));
    const shouldFail = to.toLowerCase().includes('fail') || to === '+10000000999';

    if (shouldFail) {
      const smsRecord = {
        id: deliveryId,
        messageId,
        provider: cfg.provider || 'mock-sms-gateway',
        to,
        from: cfg.from || process.env.MOCK_SMS_FROM || '+15005550006',
        message,
        segments,
        status: 'failed',
        error: 'Simulated carrier rejection for test phone number',
        ruleName: action?.ruleName || '',
        nodeId: action?.nodeId || '',
        ownerId: action?.ownerId || null,
        severity: action?.severity || 'warning',
        sentAt: new Date().toISOString(),
      };
      pushBounded(this.mockSmsInbox, smsRecord, MAX_IN_MEMORY_ITEMS);
      return {
        status: 'failed',
        target: to,
        attempts: 1,
        latencyMs: Date.now() - startedAt,
        messageId,
        error: smsRecord.error,
        metadata: { provider: smsRecord.provider, segments },
      };
    }

    // Optional external SMS webhook forwarding if configured via environment
    let forwardedStatus = null;
    const forwardUrl = cfg.smsWebhookUrl || process.env.SMS_WEBHOOK_URL;
    if (forwardUrl && typeof this.fetchImpl === 'function') {
      try {
        const res = await this.fetchImpl(resolveWebhookUrl(forwardUrl), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-NexusFlow-Delivery': deliveryId },
          body: JSON.stringify({ to, message, messageId, ruleName: action?.ruleName, severity: action?.severity }),
        });
        forwardedStatus = res.status;
      } catch (err) {
        return {
          status: 'failed',
          target: to,
          attempts: 1,
          latencyMs: Date.now() - startedAt,
          messageId,
          error: `SMS gateway forward failed: ${err.message}`,
        };
      }
    }

    const smsRecord = {
      id: deliveryId,
      messageId,
      provider: forwardUrl ? 'sms-webhook-bridge' : (cfg.provider || 'mock-sms-gateway'),
      to,
      from: cfg.from || process.env.MOCK_SMS_FROM || '+15005550006',
      message,
      segments,
      status: 'delivered',
      httpStatus: forwardedStatus,
      ruleName: action?.ruleName || '',
      nodeId: action?.nodeId || '',
      ownerId: action?.ownerId || null,
      severity: action?.severity || 'warning',
      sentAt: new Date().toISOString(),
    };
    pushBounded(this.mockSmsInbox, smsRecord, MAX_IN_MEMORY_ITEMS);

    return {
      status: 'delivered',
      target: to,
      attempts: 1,
      latencyMs: Date.now() - startedAt,
      httpStatus: forwardedStatus,
      messageId,
      responsePreview: JSON.stringify({ sid: messageId, status: 'delivered', segments }),
      error: null,
      metadata: { provider: smsRecord.provider, segments, from: smsRecord.from },
    };
  }

  async _dispatchMockEmail(action, cfg, deliveryId) {
    const startedAt = Date.now();
    const to = String(action?.target || '').trim();
    if (!to || !to.includes('@')) {
      return {
        status: 'failed',
        target: to || null,
        attempts: 1,
        latencyMs: Date.now() - startedAt,
        error: 'Valid recipient email address is required',
        messageId: null,
      };
    }

    const messageId = `MSG-${randomBytes(8).toString('hex')}`;
    const subject = `[NexusFlow ${(action?.severity || 'alert').toUpperCase()}] ${action?.ruleName || action?.label || 'Rule Alert'}`;
    const emailRecord = {
      id: deliveryId,
      messageId,
      provider: 'mock-smtp-ses',
      to,
      from: cfg.from || process.env.MOCK_EMAIL_FROM || 'alerts@nexusflow.local',
      subject,
      body: String(action?.message || ''),
      status: 'delivered',
      ruleName: action?.ruleName || '',
      nodeId: action?.nodeId || '',
      ownerId: action?.ownerId || null,
      severity: action?.severity || 'warning',
      sentAt: new Date().toISOString(),
    };
    pushBounded(this.mockEmailOutbox, emailRecord, MAX_IN_MEMORY_ITEMS);

    return {
      status: 'delivered',
      target: to,
      attempts: 1,
      latencyMs: Date.now() - startedAt,
      messageId,
      responsePreview: JSON.stringify({ messageId, accepted: [to] }),
      error: null,
      metadata: { provider: emailRecord.provider, subject },
    };
  }

  /**
   * Dispatches an outbound integration for a triggered rule action.
   * Never throws; returns a structured delivery record.
   */
  async dispatch(action, { baseUrl } = {}) {
    const channel = String(action?.kind || action?.channel || 'log').trim().toLowerCase();
    const deliveryId = `dlv_${randomUUID()}`;
    const cfg = {
      ...(action?.integration || {}),
      ...(action?._outbound || {}),
      ...(baseUrl ? { baseUrl } : {}),
    };

    const baseRecord = {
      deliveryId,
      alertId: action?.id || action?._id ? String(action.id || action._id) : null,
      nodeId: String(action?.nodeId || 'unknown'),
      runtimeId: action?.runtimeId != null ? String(action.runtimeId) : null,
      graphId: action?.graphId != null ? String(action.graphId) : null,
      ruleName: String(action?.ruleName || action?.label || ''),
      ownerId: action?.ownerId != null ? String(action.ownerId) : null,
      channel: ['webhook', 'sms', 'email', 'log', 'alert'].includes(channel) ? channel : 'log',
      target: action?.target != null ? String(action.target) : null,
      message: String(action?.message || ''),
      dispatchedAt: new Date().toISOString(),
    };

    if (channel === 'log' || channel === 'alert') {
      return this._recordDelivery({
        ...baseRecord,
        status: 'skipped',
        attempts: 0,
        latencyMs: 0,
        method: null,
        httpStatus: null,
        messageId: null,
        responsePreview: channel === 'alert' ? 'Broadcasted to WebSocket UI' : 'Recorded in audit log',
        error: null,
        metadata: { localChannel: true },
      });
    }

    const cooldown = this._checkCooldown(action, cfg);
    if (cooldown.throttled) {
      return this._recordDelivery({
        ...baseRecord,
        status: 'throttled',
        attempts: 0,
        latencyMs: 0,
        method: channel === 'webhook' ? normalizeMethod(cfg.method) : null,
        httpStatus: null,
        messageId: null,
        responsePreview: null,
        error: `Suppressed by cooldown (${cooldown.cooldownMs}ms, retry in ${cooldown.retryAfterMs}ms)`,
        metadata: { cooldownMs: cooldown.cooldownMs, retryAfterMs: cooldown.retryAfterMs },
      });
    }

    let outcome;
    try {
      if (channel === 'webhook') {
        outcome = await this._dispatchWebhook(action, cfg, deliveryId);
      } else if (channel === 'sms') {
        outcome = await this._dispatchMockSms(action, cfg, deliveryId);
      } else if (channel === 'email') {
        outcome = await this._dispatchMockEmail(action, cfg, deliveryId);
      } else {
        outcome = {
          status: 'skipped',
          attempts: 0,
          latencyMs: 0,
          error: null,
          responsePreview: `Unsupported outbound channel: ${channel}`,
        };
      }
    } catch (err) {
      outcome = {
        status: 'failed',
        attempts: 1,
        latencyMs: 0,
        error: err.message || 'Outbound dispatch error',
      };
    }

    return this._recordDelivery({
      ...baseRecord,
      method: null,
      httpStatus: null,
      messageId: null,
      responsePreview: null,
      error: null,
      metadata: null,
      ...outcome,
    });
  }

  /**
   * Built-in mock webhook receiver sink for local testing & verification.
   */
  receiveMockWebhook({ method = 'POST', headers = {}, body = null, rawBody = '', secret = null } = {}) {
    const sigHeader = headers['x-nexusflow-signature'] || headers['X-NexusFlow-Signature'] || null;
    const signatureCheck = verifyWebhookSignature(rawBody || JSON.stringify(body ?? {}), sigHeader, secret);

    const receipt = {
      receiptId: `whr_${randomUUID()}`,
      deliveryId: headers['x-nexusflow-delivery'] || headers['X-NexusFlow-Delivery'] || body?.deliveryId || null,
      event: headers['x-nexusflow-event'] || headers['X-NexusFlow-Event'] || body?.event || 'webhook',
      method,
      signaturePresent: Boolean(sigHeader),
      signatureValid: signatureCheck.checked ? signatureCheck.valid : null,
      headers: {
        'content-type': headers['content-type'] || null,
        'x-nexusflow-event': headers['x-nexusflow-event'] || null,
        'x-nexusflow-delivery': headers['x-nexusflow-delivery'] || null,
        'x-nexusflow-signature': sigHeader,
      },
      body,
      receivedAt: new Date().toISOString(),
    };

    pushBounded(this.mockWebhookReceipts, receipt, 100);
    return receipt;
  }

  async listDeliveries({ ownerId = null, channel = null, status = null, limit = 50 } = {}) {
    const safeLimit = clampNumber(limit, 1, 200, 50);

    if (mongoose.connection.readyState === 1) {
      try {
        const query = {};
        if (ownerId) query.ownerId = String(ownerId);
        if (channel) query.channel = String(channel);
        if (status) query.status = String(status);
        const docs = await OutboundDelivery.find(query).sort({ dispatchedAt: -1 }).limit(safeLimit).lean();
        if (docs.length > 0 || this.deliveries.length === 0) {
          return docs;
        }
      } catch (err) {
        console.error('[outbound] Failed to query OutboundDelivery:', err.message);
      }
    }

    return this.deliveries
      .filter((d) => {
        if (ownerId && d.ownerId && d.ownerId !== String(ownerId)) return false;
        if (channel && d.channel !== String(channel)) return false;
        if (status && d.status !== String(status)) return false;
        return true;
      })
      .slice(0, safeLimit);
  }

  listMockSms({ ownerId = null, limit = 50 } = {}) {
    const safeLimit = clampNumber(limit, 1, 200, 50);
    return this.mockSmsInbox
      .filter((item) => !ownerId || !item.ownerId || item.ownerId === String(ownerId))
      .slice(0, safeLimit);
  }

  listMockEmails({ ownerId = null, limit = 50 } = {}) {
    const safeLimit = clampNumber(limit, 1, 200, 50);
    return this.mockEmailOutbox
      .filter((item) => !ownerId || !item.ownerId || item.ownerId === String(ownerId))
      .slice(0, safeLimit);
  }

  listMockWebhooks({ limit = 50 } = {}) {
    const safeLimit = clampNumber(limit, 1, 100, 50);
    return this.mockWebhookReceipts.slice(0, safeLimit);
  }

  clearMockSms({ ownerId = null } = {}) {
    if (!ownerId) {
      const count = this.mockSmsInbox.length;
      this.mockSmsInbox.length = 0;
      return count;
    }
    const before = this.mockSmsInbox.length;
    this.mockSmsInbox = this.mockSmsInbox.filter((item) => item.ownerId && item.ownerId !== String(ownerId));
    return before - this.mockSmsInbox.length;
  }

  clearMockWebhooks() {
    const count = this.mockWebhookReceipts.length;
    this.mockWebhookReceipts.length = 0;
    return count;
  }
}

export const outboundService = new OutboundIntegrationService();
