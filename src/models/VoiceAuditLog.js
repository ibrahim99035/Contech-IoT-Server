const mongoose = require('mongoose');

/**
 * Audit trail for voice commands. Never stores tokens, passwords, or raw
 * provider payloads; only the actor, target device, normalized command and
 * result.
 */
const voiceAuditLogSchema = new mongoose.Schema({
  platform: {
    type: String,
    enum: ['google', 'alexa'],
    required: true
  },
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  device: { type: mongoose.Schema.Types.ObjectId, ref: 'Device' },
  apartment: { type: mongoose.Schema.Types.ObjectId, ref: 'Apartment' },
  room: { type: mongoose.Schema.Types.ObjectId, ref: 'Room' },
  command: { type: String, required: true },
  params: { type: mongoose.Schema.Types.Mixed },
  result: {
    type: String,
    enum: ['success', 'error'],
    required: true
  },
  errorCode: { type: String },
  requestId: { type: String },
  latencyMs: { type: Number }
}, { timestamps: true });

voiceAuditLogSchema.index({ user: 1, createdAt: -1 });
voiceAuditLogSchema.index({ platform: 1, createdAt: -1 });
voiceAuditLogSchema.index({ device: 1, createdAt: -1 });

module.exports = mongoose.model('VoiceAuditLog', voiceAuditLogSchema);
