const mongoose = require('mongoose');
const SubscriptionLimits = require('../models/SubscriptionLimits');
const { SubscriptionPlan, Feature } = require('../models/subscriptionSystemModels'); // Adjust path as needed
const logger = require('../config/logger');

// Features data
const defaultFeatures = [
  { name: 'Basic Support', description: 'Email support during business hours' },
  { name: 'Premium Support', description: '24/7 priority support via email and chat' },
  { name: 'Advanced Analytics', description: 'Detailed analytics and reporting dashboard' },
  { name: 'Custom Integrations', description: 'Connect with third-party services' },
  { name: 'Multi-user Access', description: 'Multiple team members can access the account' },
  { name: 'API Access', description: 'Full API access for custom integrations' },
  { name: 'White-label Options', description: 'Customize branding and interface' },
  { name: 'Advanced Security', description: 'Enhanced security features and compliance' }
];

// Subscription Plans data
const defaultPlans = [
  {
    name: 'free',
    description: 'Basic plan with essential features',
    descriptionAr: 'خطة أساسية بالمميزات الأساسية',
    price: 0,
    currency: 'USD',
    billingCycle: 'monthly',
    features: ['Basic Support'],
    trialPeriod: 0,
    status: 'active'
  },
  {
    name: 'gold',
    description: 'Advanced plan for power users',
    descriptionAr: 'خطة متقدمة للمستخدمين المحترفين',
    price: 29.99,
    currency: 'USD',
    billingCycle: 'monthly',
    features: ['Premium Support', 'Advanced Analytics', 'Multi-user Access'],
    trialPeriod: 14,
    status: 'active',
    badge: 'most_popular'
  },
  {
    name: 'platinum',
    description: 'Premium plan with maximum features',
    descriptionAr: 'خطة متميزة بأقصى المميزات',
    price: 99.99,
    currency: 'USD',
    billingCycle: 'monthly',
    features: ['Premium Support', 'Advanced Analytics', 'Custom Integrations', 'Multi-user Access', 'API Access', 'White-label Options', 'Advanced Security'],
    trialPeriod: 30,
    status: 'active'
  }
];

// Subscription Limits data
const defaultLimits = [
  {
    planName: 'free',
    limits: {
      apartments: { owned: 1, memberships: 2 },
      members: { perApartment: 3 },
      rooms: { perApartment: 3 },
      devices: { perRoom: 2 },
      tasks: { perDevice: 5, totalPerUser: 10 }
    },
    description: 'Basic plan with essential features'
  },
  {
    planName: 'gold',
    limits: {
      apartments: { owned: 3, memberships: 5 },
      members: { perApartment: 6 },
      rooms: { perApartment: 8 },
      devices: { perRoom: 6 },
      tasks: { perDevice: 15, totalPerUser: 50 }
    },
    description: 'Advanced plan for power users'
  },
  {
    planName: 'platinum',
    limits: {
      apartments: { owned: 10, memberships: 20 },
      members: { perApartment: 20 },
      rooms: { perApartment: 20 },
      devices: { perRoom: 15 },
      tasks: { perDevice: 50, totalPerUser: 200 }
    },
    description: 'Premium plan with maximum features'
  }
];

async function seedFeatures() {
  const existingFeatures = await Feature.countDocuments();
  
  if (existingFeatures > 0) {
    logger.info(`Features already exist (${existingFeatures} features found). Skipping features seed.`);
    return;
  }
  
  logger.info('No features found. Seeding default features...');
  
  for (const feature of defaultFeatures) {
    const createdFeature = await Feature.create(feature);
    logger.info(`Created feature: ${createdFeature.name}`);
  }
  
  logger.info('Features seeded successfully');
}

async function seedSubscriptionPlans() {
  logger.info('Checking subscription plans...');
  
  for (const plan of defaultPlans) {
    const existingPlan = await SubscriptionPlan.findOne({ name: plan.name });

    if (existingPlan) {
      // Keep the badge in sync for plans that were seeded before the field
      // existed. Copy fields are filled only when they are genuinely missing in
      // the database so an admin can edit pricing, currency, or descriptions
      // without the seeder reverting it. Raw update filters are used because
      // Mongoose applies schema defaults when hydrating a document.
      if (plan.badge && existingPlan.badge !== plan.badge) {
        await SubscriptionPlan.updateOne(
          { _id: existingPlan._id },
          { $set: { badge: plan.badge } }
        );
        logger.info(`Updated subscription plan badge: ${plan.name} -> ${plan.badge}`);
      }

      for (const field of ['currency', 'descriptionAr']) {
        if (!plan[field]) continue;
        const result = await SubscriptionPlan.updateOne(
          {
            _id: existingPlan._id,
            $or: [
              { [field]: { $exists: false } },
              { [field]: null },
              { [field]: '' }
            ]
          },
          { $set: { [field]: plan[field] } }
        );
        if (result.modifiedCount > 0) {
          logger.info(`Filled missing ${field} for subscription plan: ${plan.name}`);
        }
      }

      logger.info(`Plan "${plan.name}" checked, existing values preserved`);
      continue;
    }

    const createdPlan = await SubscriptionPlan.create(plan);
    logger.info(`Created subscription plan: ${createdPlan.name} - ${createdPlan.price}`);
  }
  
  logger.info('Subscription plans seeding completed');
}

// Add only missing leaf values. Admin-edited limits are preserved; this repairs
// rows created before a limit key existed (for example `members`).
function fillMissingLimits(target, defaults) {
  let changed = false;
  for (const [key, value] of Object.entries(defaults)) {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (!target[key] || typeof target[key] !== 'object') {
        target[key] = {};
        changed = true;
      }
      if (fillMissingLimits(target[key], value)) changed = true;
    } else if (target[key] === undefined || target[key] === null) {
      target[key] = value;
      changed = true;
    }
  }
  return changed;
}

async function seedSubscriptionLimits() {
  logger.info('Checking subscription limits...');
  
  for (const limit of defaultLimits) {
    const existingLimit = await SubscriptionLimits.findOne({ planName: limit.planName });
    
    if (existingLimit) {
      const current = existingLimit.limits
        ? (existingLimit.limits.toObject ? existingLimit.limits.toObject() : existingLimit.limits)
        : {};
      const merged = JSON.parse(JSON.stringify(current));
      if (fillMissingLimits(merged, limit.limits)) {
        existingLimit.limits = merged;
        await existingLimit.save();
        logger.info(`Filled missing subscription limits for "${limit.planName}"`);
      } else {
        logger.info(`Limit for "${limit.planName}" already exists, skipping`);
      }
      continue;
    }
    
    const createdLimit = await SubscriptionLimits.create(limit);
    logger.info(`Created subscription limit: ${createdLimit.planName}`);
  }
  
  logger.info('Subscription limits seeding completed');
}

async function seedAll() {
  try {
    if (mongoose.connection.readyState === 0) {
      await mongoose.connect(process.env.MONGODB_URI);
    }
    
    logger.info('Starting subscription system seeding...');
    
    // Seed in order: Features -> Plans -> Limits
    await seedFeatures();
    await seedSubscriptionPlans();
    await seedSubscriptionLimits();
    
    logger.info('All subscription system data seeded successfully');
    
  } catch (error) {
    logger.error('Error seeding subscription system:', error);
    throw error;
  }
}

// For direct execution
if (require.main === module) {
  seedAll()
    .then(() => process.exit(0))
    .catch(() => process.exit(1));
}

module.exports = seedAll;