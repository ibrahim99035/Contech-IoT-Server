const Joi = require('joi');

const objectId = Joi.string().pattern(/^[0-9a-fA-F]{24}$/);

const createOrganizationSchema = Joi.object({
  name: Joi.string().trim().min(2).max(120).required(),
  billingEmail: Joi.string().trim().email().max(254).allow('', null),
  timezone: Joi.string().trim().max(80).default('UTC'),
  locale: Joi.string().valid('en', 'ar').default('en'),
  settings: Joi.object({
    allowManagerInvites: Joi.boolean(),
    residentInvitesEnabled: Joi.boolean()
  }).default({})
});

const updateOrganizationSchema = Joi.object({
  name: Joi.string().trim().min(2).max(120),
  billingEmail: Joi.string().trim().email().max(254).allow('', null),
  timezone: Joi.string().trim().max(80),
  locale: Joi.string().valid('en', 'ar'),
  settings: Joi.object({
    allowManagerInvites: Joi.boolean(),
    residentInvitesEnabled: Joi.boolean()
  })
}).min(1);

const transferOwnershipSchema = Joi.object({
  userId: objectId.required()
});

const inviteOrganizationMemberSchema = Joi.object({
  email: Joi.string().trim().email().max(254).required(),
  role: Joi.string().valid('admin', 'manager', 'operator', 'viewer').required()
});

const updateOrganizationMemberSchema = Joi.object({
  role: Joi.string().valid('admin', 'manager', 'operator', 'viewer'),
  status: Joi.string().valid('active', 'suspended')
}).min(1);

const createUnitSchema = Joi.object({
  name: Joi.string().trim().min(1).max(120).required(),
  unitLabel: Joi.string().trim().max(60).allow('', null),
  address: Joi.string().trim().max(300).allow('', null),
  propertyId: objectId.allow(null)
});

const updateUnitSchema = Joi.object({
  name: Joi.string().trim().min(1).max(120),
  unitLabel: Joi.string().trim().max(60).allow('', null),
  address: Joi.string().trim().max(300).allow('', null),
  propertyId: objectId.allow(null)
}).min(1);

const bulkCreateUnitsSchema = Joi.object({
  units: Joi.array().items(createUnitSchema).min(1).max(50).required()
});


const createPropertySchema = Joi.object({
  name: Joi.string().trim().min(1).max(120).required(),
  address: Joi.string().trim().max(300).allow('', null),
  timezone: Joi.string().trim().max(80)
});

const updatePropertySchema = Joi.object({
  name: Joi.string().trim().min(1).max(120),
  address: Joi.string().trim().max(300).allow('', null),
  timezone: Joi.string().trim().max(80)
}).min(1);

const inviteResidentSchema = Joi.object({
  email: Joi.string().trim().email().max(254).required(),
  role: Joi.string().valid('resident', 'manager', 'viewer').default('resident')
});

const updateResidentSchema = Joi.object({
  role: Joi.string().valid('resident', 'manager', 'viewer'),
  status: Joi.string().valid('active', 'suspended', 'moved_out')
}).min(1);

const paginationSchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  search: Joi.string().trim().max(120).allow('', null),
  status: Joi.string().trim().max(40).allow('', null)
});

module.exports = {
  createOrganizationSchema,
  updateOrganizationSchema,
  transferOwnershipSchema,
  inviteOrganizationMemberSchema,
  updateOrganizationMemberSchema,
  createUnitSchema,
  updateUnitSchema,
  bulkCreateUnitsSchema,
  inviteResidentSchema,
  updateResidentSchema,
  createPropertySchema,
  updatePropertySchema,
  paginationSchema
};
