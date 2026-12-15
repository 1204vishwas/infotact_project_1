import mongoose from 'mongoose';

const outboundDeliverySchema = new mongoose.Schema(
  {
    deliveryId: { type: String, required: true, unique: true, index: true },
    alertId: { type: String, default: null, index: true },
    nodeId: { type: String, required: true, index: true },
    runtimeId: { type: String, default: null, index: true },
    graphId: { type: String, default: null, index: true },
    ruleName: { type: String, default: '' },
    ownerId: { type: String, default: null, index: true },
    channel: {
      type: String,
      required: true,
      enum: ['webhook', 'sms', 'email', 'log', 'alert'],
      index: true,
    },
    target: { type: String, default: null },
    status: {
      type: String,
      required: true,
      enum: ['delivered', 'failed', 'throttled', 'skipped'],
      index: true,
    },
    method: { type: String, default: null },
    httpStatus: { type: Number, default: null },
    messageId: { type: String, default: null },
    attempts: { type: Number, default: 1 },
    latencyMs: { type: Number, default: 0 },
    message: { type: String, default: '' },
    responsePreview: { type: String, default: null },
    error: { type: String, default: null },
    metadata: { type: mongoose.Schema.Types.Mixed, default: null },
    dispatchedAt: { type: Date, required: true, default: Date.now, index: true },
  },
  {
    timestamps: true,
    versionKey: false,
  }
);

outboundDeliverySchema.index({ ownerId: 1, dispatchedAt: -1 });
outboundDeliverySchema.index({ channel: 1, dispatchedAt: -1 });

export const OutboundDelivery = mongoose.model('OutboundDelivery', outboundDeliverySchema);
