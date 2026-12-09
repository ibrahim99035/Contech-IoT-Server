const asyncHandler = require('express-async-handler');
const Organization = require('../../models/Organization');
const OrganizationMember = require('../../models/OrganizationMember');
const OrganizationAuditLog = require('../../models/OrganizationAuditLog');
const Apartment = require('../../models/Apartment');
const Invitation = require('../../models/Invitation');
const { SubscriptionPlan, Subscription } = require('../../models/subscriptionSystemModels');
const SubscriptionLimiter = require('../../utils/subscriptionLimiter');
const auditService = require('../../services/auditService');
const { AppError } = require('../../middleware/errorHandler');
const { success } = require('../../utils/response');
const logger = require('../../config/logger');
const {
  safeUser,
  parsePagination,
  getOrganizationSubscription,
  subscriptionView
} = require('./helpers');

async function ensureFreePlan() {
  let plan = await SubscriptionPlan.findOne({ name: 'free', status: 'active' });
  if (!plan) {
    plan = await SubscriptionPlan.create({
      name: 'free',
      description: 'Basic plan with essential features',
      price: 0,
      billingCycle: 'monthly',
      features: ['Basic Support'],
      trialPeriod: 0,
      status: 'active',
      isPublic: true
    });
  }
  return plan;
}

exports.createOrganization = asyncHandler(async (req, res) => {
  const ownedCount = await OrganizationMember.countDocuments({
    user: req.user._id,
    role: 'owner',
    status: 'active'
  });
  if (ownedCount > 0) {
    throw new AppError(
      'You already own a portfolio. Additional portfolios require support approval.',
      409,
      'ORGANIZATION_ALREADY_OWNED'
    );
  }

  const organization = await Organization.create({
    name: req.body.name,
    owner: req.user._id,
    billingEmail: req.body.billingEmail || req.user.email,
    timezone: req.body.timezone || 'UTC',
    locale: req.body.locale || 'en',
    settings: req.body.settings || {}
  });

  try {
    const membership = await OrganizationMember.create({
      organization: organization._id,
      user: req.user._id,
      role: 'owner',
      status: 'active',
      source: 'creator',
      joinedAt: new Date()
    });

    const plan = await ensureFreePlan();
    const subscription = await Subscription.create({
      organization: organization._id,
      subscriptionPlan: plan._id,
      status: 'active',
      startDate: new Date(),
      autoRenew: true
    });

    await auditService.record({
      organization: organization._id,
      actor: req.user._id,
      action: 'organization.created',
      targetType: 'organization',
      targetId: organization._id,
      metadata: { name: organization.name },
      req
    });

    return success(res, {
      organization,
      membership,
      subscription: subscriptionView(await Subscription.findById(subscription._id).populate('subscriptionPlan'))
    }, 'Portfolio created successfully', 201);
  } catch (error) {
    // Do not leave a half-created portfolio behind.
    await Promise.allSettled([
      Subscription.deleteOne({ organization: organization._id }),
      OrganizationMember.deleteMany({ organization: organization._id }),
      Organization.deleteOne({ _id: organization._id })
    ]);
    throw error;
  }
});

exports.listOrganizations = asyncHandler(async (req, res) => {
  const memberships = await OrganizationMember.find({
    user: req.user._id,
    status: 'active'
  }).populate('organization');

  const byId = new Map();
  for (const membership of memberships) {
    if (!membership.organization || membership.organization.status === 'archived') continue;
    byId.set(String(membership.organization._id), {
      organization: membership.organization,
      role: membership.role,
      membership
    });
  }

  // Defensive fallback for an owner whose membership document is missing.
  const owned = await Organization.find({
    owner: req.user._id,
    status: { $ne: 'archived' }
  });
  for (const organization of owned) {
    if (byId.has(String(organization._id))) continue;
    byId.set(String(organization._id), { organization, role: 'owner', membership: null });
  }

  const organizations = [];
  for (const entry of byId.values()) {
    const subscription = await getOrganizationSubscription(entry.organization._id);
    organizations.push({
      ...entry,
      subscription: subscriptionView(subscription)
    });
  }

  organizations.sort((a, b) => new Date(b.organization.createdAt) - new Date(a.organization.createdAt));
  return success(res, { organizations }, 'Portfolios retrieved successfully');
});

exports.getOrganization = asyncHandler(async (req, res) => {
  const access = req.orgAccess;
  const organization = access.organization;
  const subscription = await getOrganizationSubscription(organization._id);

  let usage = null;
  try {
    usage = await SubscriptionLimiter.getOrganizationUsage(organization._id);
  } catch (error) {
    logger.warn('Could not compute organization usage', {
      organizationId: String(organization._id),
      error: error.message
    });
  }

  return success(res, {
    organization,
    role: access.roleName,
    membership: access.membership,
    subscription: subscriptionView(subscription),
    usage
  }, 'Portfolio retrieved successfully');
});

exports.updateOrganization = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;

  if (req.body.name !== undefined) organization.name = req.body.name;
  if (req.body.billingEmail !== undefined) organization.billingEmail = req.body.billingEmail || undefined;
  if (req.body.timezone !== undefined) organization.timezone = req.body.timezone;
  if (req.body.locale !== undefined) organization.locale = req.body.locale;
  if (req.body.settings !== undefined) {
    organization.settings = {
      ...(organization.settings || {}),
      ...req.body.settings
    };
  }

  await organization.save();
  await auditService.record({
    organization: organization._id,
    actor: req.user._id,
    action: 'organization.updated',
    targetType: 'organization',
    targetId: organization._id,
    metadata: { fields: Object.keys(req.body) },
    req
  });

  return success(res, { organization }, 'Portfolio updated successfully');
});

exports.archiveOrganization = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const apartmentCount = await Apartment.countDocuments({ organization: organization._id });
  if (apartmentCount > 0) {
    throw new AppError(
      'Move or delete all units before archiving this portfolio.',
      409,
      'ORGANIZATION_HAS_UNITS'
    );
  }

  organization.status = 'archived';
  await organization.save();
  await OrganizationMember.updateMany(
    { organization: organization._id, status: 'active' },
    { $set: { status: 'suspended' } }
  );
  await Invitation.updateMany(
    { organization: organization._id, status: 'pending' },
    { $set: { status: 'revoked', revokedAt: new Date() } }
  );
  await Subscription.updateMany(
    { organization: organization._id, status: 'active' },
    { $set: { status: 'canceled', cancellationReason: 'Portfolio archived' } }
  );

  await auditService.record({
    organization: organization._id,
    actor: req.user._id,
    action: 'organization.archived',
    targetType: 'organization',
    targetId: organization._id,
    req
  });

  return success(res, { organization }, 'Portfolio archived successfully');
});

exports.transferOwnership = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const newOwnerId = req.body.userId;

  const targetMembership = await OrganizationMember.findOne({
    organization: organization._id,
    user: newOwnerId,
    status: 'active'
  }).populate('user', 'name email role');

  if (!targetMembership) {
    throw new AppError('The new owner must be an active portfolio member.', 400, 'INVALID_OWNER');
  }

  const currentOwnerMembership = await OrganizationMember.findOne({
    organization: organization._id,
    user: organization.owner,
    status: 'active'
  });

  // The partial unique index allows only one active owner. Demote the current
  // owner first, then promote the target.
  if (currentOwnerMembership) {
    currentOwnerMembership.role = 'admin';
    await currentOwnerMembership.save();
  }
  targetMembership.role = 'owner';
  await targetMembership.save();

  organization.owner = newOwnerId;
  await organization.save();

  await auditService.record({
    organization: organization._id,
    actor: req.user._id,
    action: 'organization.ownership_transferred',
    targetType: 'user',
    targetId: newOwnerId,
    metadata: { previousOwner: String(req.user._id) },
    req
  });

  return success(res, {
    organization,
    newOwner: safeUser(targetMembership.user)
  }, 'Ownership transferred successfully');
});

exports.getUsage = asyncHandler(async (req, res) => {
  const usage = await SubscriptionLimiter.getOrganizationUsage(req.orgAccess.organization._id);
  return success(res, usage, 'Portfolio usage retrieved successfully');
});

exports.getAuditLog = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { organization: organizationId };
  if (req.query.action) filter.action = req.query.action;
  if (req.query.targetType) filter.targetType = req.query.targetType;

  const [events, total] = await Promise.all([
    OrganizationAuditLog.find(filter)
      .populate('actor', 'name email role')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    OrganizationAuditLog.countDocuments(filter)
  ]);

  return success(res, {
    events,
    pagination: { page, limit, total, pages: Math.ceil(total / limit) }
  }, 'Audit log retrieved successfully');
});

exports.getOverview = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const usage = await SubscriptionLimiter.getOrganizationUsage(organization._id);

  const recentUnits = await Apartment.find({ organization: organization._id })
    .sort({ createdAt: -1 })
    .limit(5)
    .select('name unitLabel address createdAt');

  return success(res, {
    organization,
    role: req.orgAccess.roleName,
    usage,
    recentUnits
  }, 'Portfolio overview retrieved successfully');
});
