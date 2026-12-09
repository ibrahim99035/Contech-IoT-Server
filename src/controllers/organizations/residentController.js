const asyncHandler = require('express-async-handler');
const Apartment = require('../../models/Apartment');
const Organization = require('../../models/Organization');
const ApartmentMembership = require('../../models/ApartmentMembership');
const Invitation = require('../../models/Invitation');
const Room = require('../../models/Room');
const Device = require('../../models/Device');
const User = require('../../models/User');
const SubscriptionLimiter = require('../../utils/subscriptionLimiter');
const auditService = require('../../services/auditService');
const { AppError } = require('../../middleware/errorHandler');
const { success } = require('../../utils/response');
const {
  safeUser,
  parsePagination,
  createInviteToken,
  sendInviteEmail,
  inviteResponse
} = require('./helpers');

async function orgApartment(organizationId, apartmentId) {
  const apartment = await Apartment.findOne({
    _id: apartmentId,
    organization: organizationId
  });
  if (!apartment) throw new AppError('Unit not found', 404, 'UNIT_NOT_FOUND');
  return apartment;
}

async function revokeUnitAccess(apartment, userId) {
  await Apartment.updateOne({ _id: apartment._id }, { $pull: { members: userId } });

  const rooms = await Room.find({ apartment: apartment._id }).select('_id');
  const roomIds = rooms.map(room => room._id);
  await Room.updateMany(
    { apartment: apartment._id },
    { $pull: { users: userId } }
  );
  if (roomIds.length > 0) {
    await Device.updateMany(
      { room: { $in: roomIds } },
      { $pull: { users: userId } }
    );
  }
  await User.updateOne({ _id: userId }, { $pull: { apartments: apartment._id } });
}

exports.listResidents = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const apartment = await orgApartment(organizationId, req.params.apartmentId);
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { apartment: apartment._id };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.role) filter.role = req.query.role;

  const [memberships, total] = await Promise.all([
    ApartmentMembership.find(filter)
      .populate('user', 'name email role active emailActivated')
      .sort({ role: 1, createdAt: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    ApartmentMembership.countDocuments(filter)
  ]);

  return success(res, {
    unit: { _id: apartment._id, name: apartment.name, unitLabel: apartment.unitLabel },
    residents: memberships.map(membership => ({
      _id: membership._id,
      user: safeUser(membership.user),
      role: membership.role,
      status: membership.status,
      source: membership.source,
      joinedAt: membership.joinedAt,
      movedOutAt: membership.movedOutAt
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) }
  }, 'Residents retrieved successfully');
});

exports.inviteResident = asyncHandler(async (req, res) => {
  let organization = req.orgAccess ? req.orgAccess.organization : null;
  let apartment;

  if (organization) {
    apartment = await orgApartment(organization._id, req.params.apartmentId);
  } else {
    // Unit manager path: requireApartmentAccess has already checked
    // resident:manage on this specific unit.
    apartment = req.apartmentAccess ? req.apartmentAccess.apartment : null;
    if (!apartment) apartment = await Apartment.findById(req.params.apartmentId);
    if (!apartment) throw new AppError('Unit not found', 404, 'UNIT_NOT_FOUND');
    if (apartment.organization) {
      organization = await Organization.findById(apartment.organization);
      if (!organization || organization.status !== 'active') {
        throw new AppError('Portfolio is not available', 404, 'ORGANIZATION_NOT_FOUND');
      }
    }
  }

  const email = String(req.body.email).toLowerCase().trim();
  const role = req.body.role || 'resident';

  const existingUser = await User.findOne({ email }).select('_id');
  if (existingUser) {
    const existingMembership = await ApartmentMembership.findOne({
      apartment: apartment._id,
      user: existingUser._id,
      status: 'active'
    });
    if (existingMembership) {
      throw new AppError('That user is already active in this unit.', 409, 'ALREADY_A_RESIDENT');
    }
  }

  const existingInvite = await Invitation.findOne({
    apartment: apartment._id,
    email,
    kind: 'apartment',
    status: 'pending',
    expiresAt: { $gt: new Date() }
  });
  if (existingInvite) {
    throw new AppError('A pending invitation already exists for that email.', 409, 'INVITATION_EXISTS');
  }

  const limit = await SubscriptionLimiter.canAddResident(apartment._id, 1);
  if (!limit.canAssign) {
    return res.status(403).json({
      success: false,
      message: limit.message,
      code: 'LIMIT_REACHED',
      current: limit.current,
      pendingInvites: limit.pendingInvites,
      limits: { membersPerApartment: limit.limit },
      billingAccount: limit.billingAccount
    });
  }

  const { token, tokenHash } = createInviteToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const invitation = await Invitation.create({
    tokenHash,
    kind: 'apartment',
    organization: organization ? organization._id : undefined,
    apartment: apartment._id,
    email,
    role,
    status: 'pending',
    invitedBy: req.user._id,
    expiresAt
  });

  const emailSent = await sendInviteEmail({
    to: email,
    apartmentName: `${apartment.name}${apartment.unitLabel ? ` (${apartment.unitLabel})` : ''}`,
    role,
    token,
    expiresAt
  });

  if (organization) {
    await auditService.record({
      organization: organization._id,
      actor: req.user._id,
      action: 'resident.invited',
    targetType: 'invitation',
    targetId: invitation._id,
      metadata: { apartmentId: String(apartment._id), email, role, emailSent },
      req
    });
  }

  return success(
    res,
    inviteResponse(invitation, token, emailSent),
    'Resident invitation created successfully',
    201
  );
});

exports.updateResident = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const apartment = await orgApartment(organizationId, req.params.apartmentId);

  const membership = await ApartmentMembership.findOne({
    apartment: apartment._id,
    user: req.params.userId
  }).populate('user', 'name email role');

  if (!membership) {
    throw new AppError('Resident not found in this unit', 404, 'RESIDENT_NOT_FOUND');
  }
  if (membership.role === 'owner') {
    throw new AppError('The unit owner cannot be changed through this endpoint.', 400, 'OWNER_ROLE_PROTECTED');
  }

  if (req.body.role !== undefined) membership.role = req.body.role;
  if (req.body.status !== undefined) {
    membership.status = req.body.status;
    if (req.body.status === 'moved_out') {
      membership.movedOutAt = new Date();
      await revokeUnitAccess(apartment, membership.user._id);
    } else if (req.body.status === 'active') {
      membership.movedOutAt = undefined;
      await Apartment.updateOne(
        { _id: apartment._id },
        { $addToSet: { members: membership.user._id } }
      );
      await User.updateOne(
        { _id: membership.user._id },
        { $addToSet: { apartments: apartment._id } }
      );
    }
  }

  await membership.save();
  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'resident.updated',
    targetType: 'user',
    targetId: membership.user._id,
    metadata: {
      apartmentId: String(apartment._id),
      role: membership.role,
      status: membership.status
    },
    req
  });

  return success(res, {
    resident: {
      _id: membership._id,
      user: safeUser(membership.user),
      role: membership.role,
      status: membership.status,
      joinedAt: membership.joinedAt,
      movedOutAt: membership.movedOutAt
    }
  }, 'Resident updated successfully');
});

exports.removeResident = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const apartment = await orgApartment(organizationId, req.params.apartmentId);

  const membership = await ApartmentMembership.findOne({
    apartment: apartment._id,
    user: req.params.userId
  });

  if (!membership) {
    throw new AppError('Resident not found in this unit', 404, 'RESIDENT_NOT_FOUND');
  }
  if (membership.role === 'owner') {
    throw new AppError('The unit owner cannot be moved out through this endpoint.', 400, 'OWNER_ROLE_PROTECTED');
  }

  membership.status = 'moved_out';
  membership.movedOutAt = new Date();
  await membership.save();
  await revokeUnitAccess(apartment, membership.user);

  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'resident.moved_out',
    targetType: 'user',
    targetId: membership.user,
    metadata: { apartmentId: String(apartment._id), role: membership.role },
    req
  });

  return success(res, null, 'Resident moved out successfully');
});
