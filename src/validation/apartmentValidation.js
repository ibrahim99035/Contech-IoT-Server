const Joi = require('joi');

exports.apartmentSchema = Joi.object({
  name: Joi.string().min(3).max(100).required(),
  unitLabel: Joi.string().trim().max(60).allow('', null),
  address: Joi.string().trim().max(300).allow('', null),
  organizationId: Joi.string().pattern(/^[0-9a-fA-F]{24}$/).allow(null),
  propertyId: Joi.string().pattern(/^[0-9a-fA-F]{24}$/).allow(null),
  // Derived from the auth token by the controller, never accepted from a body.
  creator: Joi.string(),
  members: Joi.array().items(Joi.string()),
  rooms: Joi.array().items(Joi.string())
});