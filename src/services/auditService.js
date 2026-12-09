const logger = require('../config/logger');
const OrganizationAuditLog = require('../models/OrganizationAuditLog');

/**
 * Best-effort audit write. A failure to record an audit event must not roll
 * back the management action itself; it is logged loudly instead.
 */
async function record({
  organization,
  actor,
  action,
  targetType,
  targetId,
  metadata,
  req
}) {
  if (!organization) return null;
  try {
    return await OrganizationAuditLog.create({
      organization,
      actor,
      action,
      targetType,
      targetId,
      metadata: metadata || undefined,
      ip: req ? req.ip : undefined,
      requestId: req ? req.id : undefined
    });
  } catch (error) {
    logger.error('Failed to write organization audit event', {
      organization: String(organization),
      action,
      error: error.message
    });
    return null;
  }
}

module.exports = { record };
