import mongoose from 'mongoose';
import { Alert } from '../models/Alert.js';
import { eventBus } from './eventBus.js';
import { ruleEngine } from './ruleEngine.js';
import { outboundService } from './outboundService.js';

const OUTBOUND_CHANNELS = new Set(['webhook', 'sms', 'email']);

function sanitizeAction(action) {
  if (!action || typeof action !== 'object') return action;
  const { _outbound, ...safe } = action;
  return safe;
}

function toAlertDocument(action) {
  const triggeredAt = action?.triggeredAt ? new Date(action.triggeredAt) : new Date();
  const kind = String(action?.kind || 'log').toLowerCase();
  const isOutbound = OUTBOUND_CHANNELS.has(kind);

  return {
    nodeId: String(action?.nodeId || 'unknown'),
    runtimeId: action?.runtimeId != null ? String(action.runtimeId) : null,
    graphId: action?.graphId != null ? String(action.graphId) : null,
    ruleName: String(action?.ruleName || ''),
    ownerId: action?.ownerId != null ? String(action.ownerId) : null,
    ownerEmail: action?.ownerEmail || null,
    kind: String(action?.kind || 'log'),
    label: String(action?.label || ''),
    target: action?.target != null ? String(action.target) : null,
    channel: action?.channel != null ? String(action.channel) : null,
    message: String(action?.message || ''),
    payload: action?.payload ?? null,
    delivery: {
      deliveryId: null,
      status: isOutbound ? 'pending' : 'skipped',
      channel: kind,
      httpStatus: null,
      messageId: null,
      attempts: 0,
      latencyMs: null,
      error: null,
      dispatchedAt: null,
    },
    triggeredAt: Number.isNaN(triggeredAt.getTime()) ? new Date() : triggeredAt,
  };
}

function toDeliverySummary(delivery) {
  if (!delivery) return null;
  return {
    deliveryId: delivery.deliveryId,
    status: delivery.status,
    channel: delivery.channel,
    target: delivery.target || null,
    method: delivery.method || null,
    httpStatus: delivery.httpStatus ?? null,
    messageId: delivery.messageId || null,
    attempts: delivery.attempts ?? 0,
    latencyMs: delivery.latencyMs ?? 0,
    responsePreview: delivery.responsePreview || null,
    error: delivery.error || null,
    dispatchedAt: delivery.dispatchedAt || new Date().toISOString(),
  };
}

/**
 * Persists every action triggered by the active rule, publishes it on the
 * event bus so the WebSocket hub can broadcast it to connected dashboards,
 * and dispatches configured outbound integrations (webhooks, mock SMS, email).
 */
export function initAlertService({ dispatchOutbound = true } = {}) {
  const handleAlert = async (action) => {
    const safeAction = sanitizeAction(action);
    const kind = String(safeAction?.kind || 'log').toLowerCase();
    const isOutbound = OUTBOUND_CHANNELS.has(kind);

    let record;
    let savedDocId = null;

    if (mongoose.connection.readyState === 1) {
      try {
        const doc = await Alert.create(toAlertDocument(safeAction));
        savedDocId = doc._id;
        record = { ...doc.toObject(), persisted: true };
      } catch (error) {
        console.error('[alerts] Failed to persist alert:', error.message);
        record = {
          ...safeAction,
          delivery: { status: isOutbound ? 'pending' : 'skipped', channel: kind },
          persisted: false,
        };
      }
    } else {
      record = {
        ...safeAction,
        delivery: { status: isOutbound ? 'pending' : 'skipped', channel: kind },
        persisted: false,
      };
    }

    eventBus.emit('alert', record);

    if (!dispatchOutbound) return;

    try {
      const delivery = await outboundService.dispatch({
        ...action,
        id: savedDocId ? String(savedDocId) : (safeAction?.id || null),
      });
      const summary = toDeliverySummary(delivery);

      if (savedDocId && mongoose.connection.readyState === 1) {
        await Alert.updateOne(
          { _id: savedDocId },
          {
            $set: {
              delivery: {
                deliveryId: summary.deliveryId,
                status: summary.status,
                channel: summary.channel,
                httpStatus: summary.httpStatus,
                messageId: summary.messageId,
                attempts: summary.attempts,
                latencyMs: summary.latencyMs,
                error: summary.error,
                dispatchedAt: summary.dispatchedAt ? new Date(summary.dispatchedAt) : new Date(),
              },
            },
          }
        ).catch((err) => {
          console.error('[alerts] Failed to update alert delivery status:', err.message);
        });
      }

      eventBus.emit('alert.delivery', {
        alertId: safeAction?.id || null,
        _id: savedDocId ? String(savedDocId) : null,
        nodeId: safeAction?.nodeId || null,
        ownerId: safeAction?.ownerId != null ? String(safeAction.ownerId) : null,
        delivery: summary,
      });
    } catch (error) {
      console.error('[alerts] Outbound dispatch error:', error.message);
    }
  };

  ruleEngine.on('alert', handleAlert);
  return () => ruleEngine.off('alert', handleAlert);
}
