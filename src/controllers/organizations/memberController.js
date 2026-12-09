const asyncHandler = require('express-async-handler');
const OrganizationMember = require('../../models/OrganizationMember');
const Invitation = require('../../models/Invitation');
const User = require('../../models/User');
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

exports.listMembers = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { organization: organizationId };
  if (req.query.status) filter.status = req.query.status;
  if (req.query.role) filter.role = req.query.role;

  const [memberships, total] = await Promise.all([
    OrganizationMember.find(filter)
      .populate('user', 'name email role active emailActivated')
      .sort({ role: 1, createdAt: 1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    OrganizationMember.countDocuments(filter)
  ]);

  return success(res, {
    members: memberships.map(membership => ({
      _id: membership._id,
      user: safeUser(membership.user),
      role: membership.role,
      status: membership.status,
      scope: membership.scope,
      joinedAt: membership.joinedAt,
      createdAt: membership.createdAt
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) }
  }, 'Portfolio members retrieved successfully');
});

exports.inviteMember = asyncHandler(async (req, res) => {
  const organization = req.orgAccess.organization;
  const email = String(req.body.email).toLowerCase().trim();
  const role = req.body.role;

  const existingUser = await User.findOne({ email }).select('_id');
  if (existingUser) {
    const existingMembership = await OrganizationMember.findOne({
      organization: organization._id,
      user: existingUser._id
    });
    if (existingMembership) {
      throw new AppError('That user is already a portfolio member.', 409, 'ALREADY_A_MEMBER');
    }
  }

  const existingInvite = await Invitation.findOne({
    organization: organization._id,
    email,
    kind: 'organization',
    status: 'pending',
    expiresAt: { $gt: new Date() }
  });
  if (existingInvite) {
    throw new AppError('A pending invitation already exists for that email.', 409, 'INVITATION_EXISTS');
  }

  const { token, tokenHash } = createInviteToken();
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);

  const invitation = await Invitation.create({
    tokenHash,
    kind: 'organization',
    organization: organization._id,
    email,
    role,
    status: 'pending',
    invitedBy: req.user._id,
    expiresAt
  });

  const emailSent = await sendInviteEmail({
    to: email,
    organizationName: organization.name,
    role,
    token,
    expiresAt
  });

  await auditService.record({
    organization: organization._id,
    actor: req.user._id,
    action: 'organization.member_invited',
    targetType: 'invitation',
    targetId: invitation._id,
    metadata: { email, role, emailSent },
    req
  });

  return success(
    res,
    inviteResponse(invitation, token, emailSent),
    'Invitation created successfully',
    201
  );
});

exports.updateMember = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const membership = await OrganizationMember.findOne({
    organization: organizationId,
    user: req.params.userId
  }).populate('user', 'name email role active emailActivated');

  if (!membership) {
    throw new AppError('Portfolio member not found', 404, 'MEMBER_NOT_FOUND');
  }
  if (membership.role === 'owner') {
    throw new AppError('Transfer ownership instead of changing the owner role.', 400, 'OWNER_ROLE_PROTECTED');
  }
  if (String(membership.user._id) === String(req.user._id) && req.body.status === 'suspended') {
    throw new AppError('You cannot suspend your own membership.', 400, 'SELF_SUSPEND');
  }

  if (req.body.role !== undefined) membership.role = req.body.role;
  if (req.body.status !== undefined) {
    membership.status = req.body.status;
    membership.suspendedAt = req.body.status === 'suspended' ? new Date() : undefined;
  }

  await membership.save();
  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'organization.member_updated',
    targetType: 'user',
    targetId: membership.user._id,
    metadata: { role: membership.role, status: membership.status },
    req
  });

  return success(res, {
    member: {
      _id: membership._id,
      user: safeUser(membership.user),
      role: membership.role,
      status: membership.status,
      joinedAt: membership.joinedAt
    }
  }, 'Portfolio member updated successfully');
});

exports.removeMember = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const membership = await OrganizationMember.findOne({
    organization: organizationId,
    user: req.params.userId
  });

  if (!membership) {
    throw new AppError('Portfolio member not found', 404, 'MEMBER_NOT_FOUND');
  }
  if (membership.role === 'owner') {
    throw new AppError('Transfer ownership before removing the owner.', 400, 'OWNER_CANNOT_BE_REMOVED');
  }
  if (String(membership.user) === String(req.user._id)) {
    throw new AppError('You cannot remove your own membership.', 400, 'SELF_REMOVE');
  }

  await membership.deleteOne();
  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'organization.member_removed',
    targetType: 'user',
    targetId: membership.user,
    metadata: { role: membership.role },
    req
  });

  return success(res, null, 'Portfolio member removed successfully');
});

exports.listInvitations = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const { page, limit, skip } = parsePagination(req.query);

  const filter = { organization: organizationId, kind: 'organization' };
  if (req.query.status) filter.status = req.query.status;

  const [invitations, total] = await Promise.all([
    Invitation.find(filter)
      .populate('invitedBy', 'name email')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean(),
    Invitation.countDocuments(filter)
  ]);

  return success(res, {
    invitations: invitations.map(invitation => ({
      _id: invitation._id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      acceptedAt: invitation.acceptedAt,
      invitedBy: safeUser(invitation.invitedBy),
      createdAt: invitation.createdAt
    })),
    pagination: { page, limit, total, pages: Math.ceil(total / limit) }
  }, 'Invitations retrieved successfully');
});

exports.revokeInvitation = asyncHandler(async (req, res) => {
  const organizationId = req.orgAccess.organization._id;
  const invitation = await Invitation.findOne({
    _id: req.params.invitationId,
    organization: organizationId,
    kind: 'organization'
  });

  if (!invitation) {
    throw new AppError('Invitation not found', 404, 'INVITATION_NOT_FOUND');
  }
  if (invitation.status !== 'pending') {
    throw new AppError('Only pending invitations can be revoked.', 400, 'INVITATION_NOT_PENDING');
  }

  invitation.status = 'revoked';
  invitation.revokedAt = new Date();
  await invitation.save();

  await auditService.record({
    organization: organizationId,
    actor: req.user._id,
    action: 'organization.invitation_revoked',
    targetType: 'invitation',
    targetId: invitation._id,
    metadata: { email: invitation.email, role: invitation.role },
    req
  });

  return success(res, { invitation }, 'Invitation revoked successfully');
});
