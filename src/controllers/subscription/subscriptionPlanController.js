const asyncHandler = require('express-async-handler');
const { SubscriptionPlan } = require('../../models/subscriptionSystemModels');
const SubscriptionLimits = require('../../models/SubscriptionLimits');
const { success } = require('../../utils/response');
const { AppError } = require('../../middleware/errorHandler');

async function attachLimits(plans) {
  const limits = await SubscriptionLimits.find({ isActive: true }).lean();
  const limitsByPlan = new Map(
    limits.map(limit => [String(limit.planName).toLowerCase(), limit.limits])
  );

  return plans.map((plan) => {
    const value = plan.toObject ? plan.toObject() : plan;
    return {
      ...value,
      limits: limitsByPlan.get(String(value.name).toLowerCase()) || null
    };
  });
}

// Create a new subscription plan
exports.createPlan = asyncHandler(async (req, res) => {
  const plan = await SubscriptionPlan.create(req.body);
  success(res, plan, 'Plan created successfully', 201);
});

// Get all public, active subscription plans with their numeric limits
exports.getPlans = asyncHandler(async (req, res) => {
  const plans = await SubscriptionPlan.find({
    status: 'active',
    isPublic: { $ne: false }
  }).sort({ price: 1 });
  success(res, await attachLimits(plans), 'Plans retrieved successfully');
});

// Get a single plan by id
exports.getPlanById = asyncHandler(async (req, res) => {
  const plan = await SubscriptionPlan.findById(req.params.id);
  if (!plan) {
    throw new AppError('Plan not found', 404, 'NOT_FOUND');
  }
  const [withLimits] = await attachLimits([plan]);
  success(res, withLimits, 'Plan retrieved successfully');
});

// Update a subscription plan
exports.updatePlan = asyncHandler(async (req, res) => {
  const plan = await SubscriptionPlan.findByIdAndUpdate(req.params.id, req.body, { new: true, runValidators: true });
  if (!plan) {
    throw new AppError('Plan not found', 404, 'NOT_FOUND');
  }
  success(res, plan, 'Plan updated successfully');
});

// Delete a subscription plan
exports.deletePlan = asyncHandler(async (req, res) => {
  const plan = await SubscriptionPlan.findByIdAndDelete(req.params.id);
  if (!plan) {
    throw new AppError('Plan not found', 404, 'NOT_FOUND');
  }
  success(res, null, 'Plan deleted successfully');
});