const asyncHandler = require('express-async-handler');
const mongoose = require('mongoose');
const Apartment = require('../../models/Apartment');
const ApartmentMembership = require('../../models/ApartmentMembership');
const Room = require('../../models/Room');
const Device = require('../../models/Device');
const User = require('../../models/User');
const Invitation = require('../../models/Invitation');
const Property = require('../../models/Property');
const SubscriptionLimiter = require('../../utils/subscriptionLimiter');
const auditService = require('../../services/auditService');
const { AppError } = require('../../middleware/errorHandler');
const { success } = require('../../utils/response');
const { parsePagination } = require('./helpers');

function unitView(apartment) {
  return {
    _id: apartment._id,
    name: apartment.name,
    unitLabel: apartment.unitLabel,
    address: apartment.address,
    organization: apartment.organization,
    property: apartment.property,
    creator: apartment.creator,
    members: apartment.members,
    roomCount: Array.isArray(apartment.rooms) ? apartment.rooms.length : undefined,
    deviceCount: Array.isArray(apartment.rooms)
      ? apartment.rooms.reduce((total, room) => total + (Array.isArray(room.devices) ? room.devices.length : 0), 0)
      : undefined,
    createdAt: apartment.createdAt,
    updatedAt: apartment.updatedAt
  };
}

async function createUnit({ req, organization, input, source = 'admin' }) {
  if (input.propertyId) {
    const property = await Property.findOne({
      _id: input.propertyId,
      organization: organization._id,
      status: 'active'
    });
    if (!property) {
      throw new AppError('Property not found in this portfolio', 404, 'PROPERTY_NOT_FOUND');
    }
  }

  const apartment = await Apartment.create({
    name: input.name,
    unitLabel: input.unitLabel || undefined,
    address: input.address || undefined,
    property: input.propertyId || undefined,
    organization: organization._id,
    creator: req.user._id,
    // The creating manager is added as a unit manager so the old mobile app
    // can still resolve the unit. Staff are not counted as residents.
    members: [req.user._id]
  });

  try {
    await ApartmentMembership.create({
      apartment: apartment._id,
      user: req.user._id,
      role: 'manager',
      status: 'active',
      source,
      invitedBy: req.user._id,
      joinedAt: new Date()
    });
    await User.findByIdAndUpdate(req.user._id, { $addToSet: { apartments: apartment._id } });
  } catch (error) {
    await Promise.allSettled([
      ApartmentMembership.deleteOne({ apartment: apartment._id, user: req.user._id }),
      Apartment.deleteOne({ _id: apartment._id })
    ]);
    throw error;
  }

  await auditService.record({
    organization: organization._id,
    actor: req.user._id,
    action: 'unit.created',
    targetType: 'apartment',
    targetId: apartment._id,
    metadata: { name: apartment.name, unitLabel: apartment.unitLabel },
    req
  });

  return apartment;
}

exports.listUnits = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const { page, limit, skip } = parsePagination(req.query);
  const filter = { organization: organizationId };

  if (req.query.search) {
    const search = String(req.query.search).trim();
    filter.$or = [
      { name: { $regex: search, $options: 'i' } },
      { unitLabel: { $regex: search, $options: 'i' } },
      { address: { $regex: search, $options: 'i' } }
    ];
  }

  const [units, total] = await Promise.all([
    Apartment.find(filter)
      .populate('rooms', 'devices')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Apartment.countDocuments(filter)
  ]);

  const apartmentIds = units.map(unit => unit._id);
  const residentCounts = await ApartmentMembership.aggregate([
    {
      $match: {
        apartment: { $in: apartmentIds },
        status: 'active',
        role: { $in: ['owner', 'resident'] }
      }
    },
    { $group: { _id: '$apartment', count: { $sum: 1 } } }
  ]);
  const residentCountByApartment = new Map(
    residentCounts.map(row => [String(row._id), row.count])
  );

  return success(res, {
    units: units.map(unit => ({
      ...unitView(unit),
      residentCount: residentCountByApartment.get(String(unit._id)) || 0
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) }
  }, 'Units retrieved successfully');
});

exports.createUnit = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const limit = await SubscriptionLimiter.canCreateApartment(req.user._id, organization._id);
  if (!limit.canCreate) {
    return res.status(403).json({
      success: false,
      message: limit.message,
      code: 'LIMIT_REACHED',
      current: limit.current,
      limits: limit.limits,
      billingAccount: limit.billingAccount
    });
  }

  if (req.body.propertyId) {
    const property = await Property.findOne({
      _id: req.body.propertyId,
      organization: organization._id,
      status: 'active'
    });
    if (!property) {
      throw new AppError('Property not found in this portfolio', 404, 'PROPERTY_NOT_FOUND');
    }
  }

  const apartment = await createUnit({
    req,
    organization,
    input: req.body,
    source: 'admin'
  });

  return success(res, { unit: unitView(apartment) }, 'Unit created successfully', 201);
});

exports.bulkCreateUnits = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const units = req.body.units || [];
  const limit = await SubscriptionLimiter.canCreateApartment(req.user._id, organization._id);
  if (!limit.canCreate) {
    return res.status(403).json({
      success: false,
      message: limit.message,
      code: 'LIMIT_REACHED',
      current: limit.current,
      limits: limit.limits,
      billingAccount: limit.billingAccount
    });
  }

  const remaining = Math.max(0, limit.limits.owned - limit.current.owned);
  if (units.length > remaining) {
    return res.status(403).json({
      success: false,
      message: `Only ${remaining} unit(s) can be added on this plan.`,
      code: 'LIMIT_REACHED',
      current: limit.current,
      limits: limit.limits,
      billingAccount: limit.billingAccount
    });
  }

  const created = [];
  const failed = [];
  for (const input of units) {
    try {
      const apartment = await createUnit({ req, organization, input, source: 'admin' });
      created.push(unitView(apartment));
    } catch (error) {
      failed.push({ name: input.name, message: error.message });
    }
  }

  return success(res, { created, failed }, 'Bulk unit creation completed', created.length ? 201 : 207);
});

exports.getUnit = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const apartment = await Apartment.findOne({
    _id: req.params.apartmentId,
    organization: organizationId
  })
    .populate('rooms', 'name type devices createdAt updatedAt')
    .populate('members', 'name email role');

  if (!apartment) {
    throw new AppError('Unit not found', 404, 'UNIT_NOT_FOUND');
  }

  const residents = await ApartmentMembership.find({
    apartment: apartment._id,
    status: 'active'
  }).populate('user', 'name email role');

  return success(res, {
    unit: unitView(apartment),
    rooms: apartment.rooms,
    residents: residents.map(membership => ({
      _id: membership._id,
      user: membership.user,
      role: membership.role,
      status: membership.status,
      joinedAt: membership.joinedAt
    }))
  }, 'Unit retrieved successfully');
});

exports.updateUnit = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const apartment = await Apartment.findOne({
    _id: req.params.apartmentId,
    organization: organizationId
  });

  if (!apartment) {
    throw new AppError('Unit not found', 404, 'UNIT_NOT_FOUND');
  }

  if (req.body.name !== undefined) apartment.name = req.body.name;
  if (req.body.unitLabel !== undefined) apartment.unitLabel = req.body.unitLabel || undefined;
  if (req.body.address !== undefined) apartment.address = req.body.address || undefined;

  if (req.body.propertyId !== undefined) {
    if (req.body.propertyId) {
      const property = await Property.findOne({
        _id: req.body.propertyId,
        organization: organizationId,
        status: 'active'
      });
      if (!property) {
        throw new AppError('Property not found in this portfolio', 404, 'PROPERTY_NOT_FOUND');
      }
      apartment.property = property._id;
    } else {
      apartment.property = undefined;
    }
  }

  await apartment.save();
  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'unit.updated',
    targetType: 'apartment',
    targetId: apartment._id,
    metadata: { fields: Object.keys(req.body) },
    req
  });

  return success(res, { unit: unitView(apartment) }, 'Unit updated successfully');
});

exports.deleteUnit = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const apartment = await Apartment.findOne({
    _id: req.params.apartmentId,
    organization: organizationId
  });

  if (!apartment) {
    throw new AppError('Unit not found', 404, 'UNIT_NOT_FOUND');
  }

  const activeResidents = await ApartmentMembership.countDocuments({
    apartment: apartment._id,
    status: 'active',
    role: { $in: ['owner', 'resident'] }
  });
  if (activeResidents > 0 && String(req.query.force) !== 'true') {
    throw new AppError(
      'This unit still has active residents. Move them out or pass force=true after confirming.',
      409,
      'UNIT_HAS_RESIDENTS'
    );
  }

  const rooms = await Room.find({ apartment: apartment._id }).select('_id');
  const roomIds = rooms.map(room => room._id);

  await Device.deleteMany({ room: { $in: roomIds } });
  await Room.deleteMany({ apartment: apartment._id });
  await ApartmentMembership.deleteMany({ apartment: apartment._id });
  await Invitation.deleteMany({ apartment: apartment._id });
  await User.updateMany(
    { apartments: apartment._id },
    { $pull: { apartments: apartment._id } }
  );
  await Apartment.deleteOne({ _id: apartment._id });

  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'unit.deleted',
    targetType: 'apartment',
    targetId: apartment._id,
    metadata: { name: apartment.name, roomCount: roomIds.length },
    req
  });

  return success(res, null, 'Unit deleted successfully');
});

// Exported for the legacy apartment controller so both paths share the same
// membership/audit behavior.
exports.createUnitDocument = createUnit;
exports.unitView = unitView;
exports.isValidObjectId = mongoose.Types.ObjectId.isValid;
