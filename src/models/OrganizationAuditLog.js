const mongoose = require('mongoose');

/**
 * Portfolio-scoped audit trail for management actions. This is separate from
 * the platform AdminActivityLog: landlords can read their own audit trail, but
 * it must never contain credentials, tokens, or password hashes.
 */
const organizationAuditLogSchema = new mongoose.Schema({
  organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
  actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  action: { type: String, required: true },
  targetType: { type: String },
  targetId: { type: mongoose.Schema.Types.ObjectId },
  metadata: { type: mongoose.Schema.Types.Mixed },
  ip: { type: String },
  requestId: { type: String }
}, { timestamps: true });

organizationAuditLogSchema.index({ organization: 1, createdAt: -1 });
organizationAuditLogSchema.index({ targetType: 1, targetId: 1 });

module.exports = mongoose.model('OrganizationAuditLog', organizationAuditLogSchema);
