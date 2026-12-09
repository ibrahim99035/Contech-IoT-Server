const crypto = require('crypto');
const { Subscription } = require('../../models/subscriptionSystemModels');
const logger = require('../../config/logger');
const { sendEmail } = require('../../utils/emailService');
const features = require('../../config/features');

function safeUser(user) {
  if (!user) return null;
  return {
    _id: user._id,
    name: user.name,
    email: user.email,
    role: user.role,
    active: user.active,
    emailActivated: user.emailActivated
  };
}

function parsePagination(query, defaults = {}) {
  const page = Math.max(1, parseInt(query.page, 10) || defaults.page || 1);
  const limit = Math.min(100, Math.max(1, parseInt(query.limit, 10) || defaults.limit || 20));
  return { page, limit, skip: (page - 1) * limit };
}

async function getOrganizationSubscription(organizationId) {
  return Subscription.findOne({ organization: organizationId, status: 'active' })
    .populate('subscriptionPlan');
}

function subscriptionView(subscription) {
  if (!subscription) return null;
  return {
    _id: subscription._id,
    status: subscription.status,
    startDate: subscription.startDate,
    renewalDate: subscription.renewalDate,
    autoRenew: subscription.autoRenew,
    plan: subscription.subscriptionPlan
      ? {
        _id: subscription.subscriptionPlan._id,
        name: subscription.subscriptionPlan.name,
        price: subscription.subscriptionPlan.price,
        billingCycle: subscription.subscriptionPlan.billingCycle,
        features: subscription.subscriptionPlan.features,
        trialPeriod: subscription.subscriptionPlan.trialPeriod
      }
      : null
  };
}

function createInviteToken() {
  const token = crypto.randomBytes(32).toString('hex');
  return {
    token,
    tokenHash: crypto.createHash('sha256').update(token).digest('hex')
  };
}

function inviteUrl(token) {
  const base = process.env.ORGANIZATION_INVITE_URL_BASE ||
    process.env.FRONTEND_URL ||
    'https://contech-iot.com';
  return `${base.replace(/\/$/, '')}/invite/${token}`;
}

async function sendInviteEmail({ to, organizationName, apartmentName, role, token, expiresAt }) {
  const url = inviteUrl(token);
  const context = organizationName || apartmentName || 'Contech';
  const html = `
    <div style="font-family: Arial, sans-serif; max-width: 600px; margin: auto; padding: 20px;">
      <h2 style="color: #1C3F7C;">You have been invited to ${context}</h2>
      <p>You have been invited as <strong>${role}</strong>.</p>
      <p>This invitation expires on ${new Date(expiresAt).toUTCString()}.</p>
      <a href="${url}" style="display:inline-block;padding:12px 20px;background:#145994;color:#fff;text-decoration:none;border-radius:6px;">Accept invitation</a>
      <p style="color:#666;font-size:12px;">If you were not expecting this invitation, you can ignore this email.</p>
    </div>
  `;

  try {
    await sendEmail({
      to,
      subject: `Invitation to ${context}`,
      text: `You have been invited to ${context} as ${role}. Accept: ${url}`,
      html
    });
    return true;
  } catch (error) {
    logger.warn('Invitation email could not be sent', { to, error: error.message });
    return false;
  }
}

function inviteResponse(invitation, token, emailSent) {
  const response = {
    invitation: {
      _id: invitation._id,
      email: invitation.email,
      kind: invitation.kind,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      organization: invitation.organization,
      apartment: invitation.apartment
    },
    emailSent
  };
  if (features.returnInviteToken()) {
    response.inviteUrl = inviteUrl(token);
  }
  return response;
}

module.exports = {
  safeUser,
  parsePagination,
  getOrganizationSubscription,
  subscriptionView,
  createInviteToken,
  inviteUrl,
  sendInviteEmail,
  inviteResponse
};
