const asyncHandler = require('express-async-handler');
const Property = require('../../models/Property');
const Apartment = require('../../models/Apartment');
const auditService = require('../../services/auditService');
const { AppError } = require('../../middleware/errorHandler');
const { success } = require('../../utils/response');
const { parsePagination } = require('./helpers');
const mongoose = require('mongoose');

function propertyView(property) {
  return {
    _id: property._id,
    name: property.name,
    address: property.address,
    timezone: property.timezone,
    status: property.status,
    createdAt: property.createdAt,
    updatedAt: property.updatedAt
  };
}

async function findProperty(organizationId, propertyId) {
  if (!mongoose.Types.ObjectId.isValid(propertyId)) {
    throw new AppError('Invalid property ID', 400, 'INVALID_ID');
  }
  const property = await Property.findOne({
    _id: propertyId,
    organization: organizationId
  });
  if (!property) throw new AppError('Property not found', 404, 'PROPERTY_NOT_FOUND');
  return property;
}

exports.listProperties = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { organization: organizationId };
  if (req.query.status) filter.status = req.query.status;
  else filter.status = 'active';
  if (req.query.search) {
    filter.name = { $regex: String(req.query.search), $options: 'i' };
  }

  const [properties, total] = await Promise.all([
    Property.find(filter).sort({ name: 1 }).skip(skip).limit(limit).lean(),
    Property.countDocuments(filter)
  ]);

  const propertyIds = properties.map(property => property._id);
  const unitCounts = await Apartment.aggregate([
    { $match: { organization: organizationId, property: { $in: propertyIds } } },
    { $group: { _id: '$property', units: { $sum: 1 } } }
  ]);
  const unitCountMap = new Map(unitCounts.map(row => [String(row._id), row.units]));

  return success(res, {
    properties: properties.map(property => ({
      ...propertyView(property),
      units: unitCountMap.get(String(property._id)) || 0
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) }
  }, 'Properties retrieved successfully');
});

exports.createProperty = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const property = await Property.create({
    organization: organization._id,
    name: req.body.name,
    address: req.body.address || undefined,
    timezone: req.body.timezone || organization.timezone || 'UTC'
  });

  await auditService.record({
    organization: organization._id,
    actor: req.user._id,
    action: 'property.created',
    targetType: 'property',
    targetId: property._id,
    metadata: { name: property.name },
    req
  });

  return success(res, { property: propertyView(property) }, 'Property created successfully', 201);
});

exports.getProperty = asyncHandler(async (req, res) => {
  const property = await findProperty(
    req.orgAccess.organization._id,
    req.params.propertyId
  );
  const units = await Apartment.find({ organization: req.orgAccess.organization._id, property: property._id })
    .select('name unitLabel address createdAt')
    .sort({ unitLabel: 1, name: 1 })
    .lean();

  return success(res, {
    property: {
      ...propertyView(property),
      units: units.map(unit => ({
        _id: unit._id,
        name: unit.name,
        unitLabel: unit.unitLabel,
        address: unit.address,
        createdAt: unit.createdAt
      }))
    }
  }, 'Property retrieved successfully');
});

exports.updateProperty = asyncHandler(async (req, res) => {
  const property = await findProperty(
    req.orgAccess.organization._id,
    req.params.propertyId
  );

  if (req.body.name !== undefined) property.name = req.body.name;
  if (req.body.address !== undefined) property.address = req.body.address || undefined;
  if (req.body.timezone !== undefined) property.timezone = req.body.timezone;
  await property.save();

  await auditService.record({
    organization: req.orgAccess.organization._id,
    actor: req.user._id,
    action: 'property.updated',
    targetType: 'property',
    targetId: property._id,
    metadata: { fields: Object.keys(req.body) },
    req
  });

  return success(res, { property: propertyView(property) }, 'Property updated successfully');
});

exports.archiveProperty = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const property = await findProperty(organizationId, req.params.propertyId);

  const unitCount = await Apartment.countDocuments({
    organization: organizationId,
    property: property._id
  });
  if (unitCount > 0) {
    throw new AppError(
      'Move or unassign all units before archiving this property.',
      409,
      'PROPERTY_HAS_UNITS'
    );
  }

  property.status = 'archived';
  await property.save();

  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'property.archived',
    targetType: 'property',
    targetId: property._id,
    metadata: { name: property.name },
    req
  });

  return success(res, { property: propertyView(property) }, 'Property archived successfully');
});
