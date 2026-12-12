import { Telemetry } from '../models/Telemetry.js';
import {
  evaluateTelemetryDocs,
  normalizeTelemetryBatch,
} from '../services/telemetryProcessor.js';

export async function ingestTelemetry(req, res) {
  try {
    const normalized = normalizeTelemetryBatch(req.body, { defaultSource: 'simulator' });
    if (!normalized.ok) {
      return res.status(normalized.status).json({ error: normalized.error });
    }

    await Telemetry.insertMany(normalized.docs, { ordered: false });

    // Feed every active compiled RxJS pipeline before responding so all rules
    // and WebSocket clients see the same ingestion instantly.
    const result = evaluateTelemetryDocs(normalized.docs, {
      totalInput: normalized.total,
      transport: 'http',
    });

    return res.status(202).json({
      accepted: result.accepted,
      rejected: result.rejected,
      evaluated: result.evaluated,
      pointsEvaluated: result.pointsEvaluated,
      activeRules: result.activeRules,
      ruleActive: result.ruleActive,
    });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to ingest telemetry', detail: error.message });
  }
}

export async function getRecentTelemetry(req, res) {
  try {
    const { deviceId, metric, limit = 100 } = req.query;
    const query = {};

    if (deviceId) query['metadata.deviceId'] = String(deviceId);
    if (metric) query['metadata.metric'] = String(metric);

    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
    const items = await Telemetry.find(query).sort({ timestamp: -1 }).limit(safeLimit).lean();

    return res.json({ items, count: items.length });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to fetch telemetry', detail: error.message });
  }
}

export async function getTelemetryStats(req, res) {
  try {
    const { deviceId, metric } = req.query;
    const match = {};

    if (deviceId) match['metadata.deviceId'] = String(deviceId);
    if (metric) match['metadata.metric'] = String(metric);

    const [stats] = await Telemetry.aggregate([
      { $match: match },
      {
        $group: {
          _id: null,
          count: { $sum: 1 },
          min: { $min: '$value' },
          max: { $max: '$value' },
          avg: { $avg: '$value' },
          latest: { $max: '$timestamp' },
        },
      },
    ]);

    return res.json(stats || { count: 0, min: null, max: null, avg: null, latest: null });
  } catch (error) {
    return res.status(500).json({ error: 'Failed to compute telemetry stats', detail: error.message });
  }
}
