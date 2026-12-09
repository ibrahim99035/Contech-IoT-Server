const asyncHandler = require('express-async-handler');
const { Subscription, SubscriptionPlan, Coupon } = require('../../models/subscriptionSystemModels');
const accessService = require('../../services/accessService');
const features = require('../../config/features');
const { success } = require('../../utils/response');
const { AppError } = require('../../middleware/errorHandler');
const logger = require('../../config/logger');

function applyCoupon(planPrice, coupon) {
  if (!coupon) return planPrice;
  return coupon.discountType === 'percentage'
    ? planPrice * (1 - coupon.discountValue / 100)
    : Math.max(0, planPrice - coupon.discountValue);
}

// Subscribe (or upgrade) the current user or an organization they administer.
exports.subscribe = asyncHandler(async (req, res) => {
  const { subscriptionPlanId, autoRenew, couponCode, organizationId } = req.body;
  const userId = req.user._id;

  const plan = await SubscriptionPlan.findById(subscriptionPlanId);
  if (!plan || plan.status !== 'active') {
    throw new AppError('Subscription plan not found', 404, 'NOT_FOUND');
  }

  if (organizationId) {
    if (!features.isOrgBillingEnabled()) {
      throw new AppError('Organization billing is not enabled', 404, 'ORG_BILLING_DISABLED');
    }
    const orgAccess = await accessService.resolveOrganizationAccess(req.user, organizationId);
    if (!orgAccess) {
      throw new AppError('Organization not found', 404, 'NOT_FOUND');
    }
    if (!accessService.hasPermission(orgAccess, accessService.PERMISSIONS.ORG_BILLING)) {
      throw new AppError('Access forbidden: only owners/admins can manage billing', 403, 'FORBIDDEN');
    }
  }

  let appliedCoupon = null;
  if (couponCode) {
    appliedCoupon = await Coupon.findOne({ code: couponCode });
    if (!appliedCoupon) {
      throw new AppError('Invalid coupon code', 400, 'INVALID_COUPON');
    }
    if (appliedCoupon.expirationDate < new Date()) {
      throw new AppError('Coupon expired', 400, 'COUPON_EXPIRED');
    }
    if (appliedCoupon.usageLimit > 0 && appliedCoupon.usedCount >= appliedCoupon.usageLimit) {
      throw new AppError('Coupon usage limit reached', 400, 'COUPON_USAGE_LIMIT');
    }
  }

  const price = applyCoupon(plan.price, appliedCoupon);

  const filter = organizationId ? { organization: organizationId } : { user: userId };
  const accountFields = organizationId ? { organization: organizationId } : { user: userId };

  let subscription = await Subscription.findOne(filter);
  if (subscription) {
    subscription.subscriptionPlan = plan._id;
    subscription.status = 'active';
    subscription.startDate = new Date();
    subscription.renewalDate = new Date(new Date().setMonth(new Date().getMonth() + 1));
    subscription.autoRenew = autoRenew ?? true;
    subscription.cancellationReason = undefined;
    await subscription.save();
  } else {
    // Construct rather than upsert so the *other* billing-account field is
    // omitted, satisfying the schema's exactly-one-account rule.
    subscription = await Subscription.create({
      ...accountFields,
      subscriptionPlan: plan._id,
      status: 'active',
      startDate: new Date(),
      renewalDate: new Date(new Date().setMonth(new Date().getMonth() + 1)),
      autoRenew: autoRenew ?? true
    });
  }

  if (appliedCoupon) {
    appliedCoupon.usedCount += 1;
    await appliedCoupon.save();
  }

  logger.info('Subscription activated', {
    billingAccount: organizationId ? `organization:${organizationId}` : `user:${userId}`,
    plan: plan.name,
    price
  });
  success(res, { subscription, plan, appliedPrice: price }, 'Subscription activated successfully', 201);
});

// Cancel the current user's or organization's subscription
exports.cancelSubscription = asyncHandler(async (req, res) => {
  const { organizationId } = req.body;

  if (organizationId) {
    if (!features.isOrgBillingEnabled()) {
      throw new AppError('Organization billing is not enabled', 404, 'ORG_BILLING_DISABLED');
    }
    const orgAccess = await accessService.resolveOrganizationAccess(req.user, organizationId);
    if (!orgAccess) {
      throw new AppError('Organization not found', 404, 'NOT_FOUND');
    }
    if (!accessService.hasPermission(orgAccess, accessService.PERMISSIONS.ORG_BILLING)) {
      throw new AppError('Access forbidden: only owners/admins can manage billing', 403, 'FORBIDDEN');
    }
  }

  const filter = organizationId
    ? { organization: organizationId, status: 'active' }
    : { user: req.user._id, status: 'active' };

  const subscription = await Subscription.findOneAndUpdate(
    filter,
    { status: 'canceled', cancellationReason: req.body.cancellationReason || null },
    { new: true }
  );

  if (!subscription) {
    throw new AppError('No active subscription found', 404, 'NOT_FOUND');
  }

  logger.info('Subscription canceled', {
    billingAccount: organizationId ? `organization:${organizationId}` : `user:${req.user._id}`
  });
  success(res, subscription, 'Subscription canceled successfully');
});

// Get the current user's subscription
exports.getMySubscription = asyncHandler(async (req, res) => {
  const subscription = await Subscription.findOne({ user: req.user._id }).populate('subscriptionPlan');
  success(res, subscription, 'Subscription retrieved successfully');
});