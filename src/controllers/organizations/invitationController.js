const crypto = require('crypto');
const asyncHandler = require('express-async-handler');
const Invitation = require('../../models/Invitation');
const Organization = require('../../models/Organization');
const OrganizationMember = require('../../models/OrganizationMember');
const Apartment = require('../../models/Apartment');
const ApartmentMembership = require('../../models/ApartmentMembership');
const User = require('../../models/User');
const auditService = require('../../services/auditService');
const { AppError } = require('../../middleware/errorHandler');
const { success } = require('../../utils/response');

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function maskEmail(email) {
  const [local, domain] = String(email || '').split('@');
  if (!domain) return '***';
  const visible = local.slice(0, 2);
  return `${visible}${'*'.repeat(Math.max(1, local.length - 2))}@${domain}`;
}

async function loadInvitation(req) {
  const invitation = await Invitation.findOne({
    tokenHash: hashToken(req.params.token)
  });
  if (!invitation) {
    throw new AppError('Invitation not found', 404, 'INVITATION_NOT_FOUND');
  }
  if (invitation.status === 'pending' && invitation.expiresAt < new Date()) {
    invitation.status = 'expired';
    await invitation.save();
    throw new AppError('Invitation has expired', 410, 'INVITATION_EXPIRED');
  }
  if (invitation.status !== 'pending') {
    throw new AppError(`Invitation is ${invitation.status}`, 410, 'INVITATION_NOT_PENDING');
  }
  return invitation;
}

exports.previewInvitation = asyncHandler(async (req, res) => {
  const invitation = await loadInvitation(req);
  const [organization, apartment] = await Promise.all([
    invitation.organization ? Organization.findById(invitation.organization).select('name') : null,
    invitation.apartment ? Apartment.findById(invitation.apartment).select('name unitLabel') : null
  ]);

  return success(res, {
    invitation: {
      kind: invitation.kind,
      email: maskEmail(invitation.email),
      role: invitation.role,
      organization: organization ? organization.name : null,
      apartment: apartment ? apartment.name : null,
      unitLabel: apartment ? apartment.unitLabel : null,
      expiresAt: invitation.expiresAt
    }
  }, 'Invitation retrieved successfully');
});

exports.acceptInvitation = asyncHandler(async (req, res) => {
  const invitation = await loadInvitation(req);

  if (String(req.user.email).toLowerCase() !== String(invitation.email).toLowerCase()) {
    throw new AppError(
      'This invitation was issued to a different email address. Sign in with that account to accept it.',
      403,
      'INVITATION_EMAIL_MISMATCH'
    );
  }

  let organization = null;
  let apartment = null;

  if (invitation.kind === 'organization') {
    organization = await Organization.findById(invitation.organization);
    if (!organization || organization.status !== 'active') {
      throw new AppError('Portfolio is not available', 404, 'ORGANIZATION_NOT_FOUND');
    }

    const existing = await OrganizationMember.findOne({
      organization: organization._id,
      user: req.user._id
    });
    if (existing && existing.status === 'active') {
      invitation.status = 'accepted';
      invitation.acceptedAt = new Date();
      invitation.acceptedBy = req.user._id;
      await invitation.save();
      return success(res, {
        organization: { _id: organization._id, name: organization.name },
        role: existing.role,
        alreadyMember: true
      }, 'You are already a member of this portfolio');
    }
    if (existing && existing.status === 'suspended') {
      throw new AppError('Your portfolio membership is suspended.', 403, 'MEMBERSHIP_SUSPENDED');
    }

    if (existing) {
      existing.role = invitation.role;
      existing.status = 'active';
      existing.invitedBy = invitation.invitedBy;
      existing.joinedAt = new Date();
      existing.suspendedAt = undefined;
      await existing.save();
    } else {
      await OrganizationMember.create({
        organization: organization._id,
        user: req.user._id,
        role: invitation.role,
        status: 'active',
        source: 'invite',
        invitedBy: invitation.invitedBy,
        joinedAt: new Date()
      });
    }
  } else {
    apartment = await Apartment.findById(invitation.apartment);
    if (!apartment) {
      throw new AppError('Unit is no longer available', 404, 'UNIT_NOT_FOUND');
    }
    if (invitation.organization) {
      organization = await Organization.findById(invitation.organization);
      if (!organization || organization.status !== 'active') {
        throw new AppError('Portfolio is not available', 404, 'ORGANIZATION_NOT_FOUND');
      }
    }

    const existing = await ApartmentMembership.findOne({
      apartment: apartment._id,
      user: req.user._id
    });
    if (existing && existing.status === 'active') {
      invitation.status = 'accepted';
      invitation.acceptedAt = new Date();
      invitation.acceptedBy = req.user._id;
      await invitation.save();
      return success(res, {
        organization: organization ? { _id: organization._id, name: organization.name } : null,
        apartment: { _id: apartment._id, name: apartment.name, unitLabel: apartment.unitLabel },
        role: existing.role,
        alreadyMember: true
      }, 'You are already a member of this unit');
    }
    if (existing && existing.status === 'suspended') {
      throw new AppError('Your unit membership is suspended.', 403, 'MEMBERSHIP_SUSPENDED');
    }
    if (existing) {
      existing.role = invitation.role;
      existing.status = 'active';
      existing.source = 'invite';
      existing.invitedBy = invitation.invitedBy;
      existing.joinedAt = new Date();
      existing.movedOutAt = undefined;
      await existing.save();
    } else {
      await ApartmentMembership.create({
        apartment: apartment._id,
        user: req.user._id,
        role: invitation.role,
        status: 'active',
        source: 'invite',
        invitedBy: invitation.invitedBy,
        joinedAt: new Date()
      });
    }

    await Apartment.updateOne(
      { _id: apartment._id },
      { $addToSet: { members: req.user._id } }
    );
    await User.updateOne(
      { _id: req.user._id },
      { $addToSet: { apartments: apartment._id } }
    );
  }

  invitation.status = 'accepted';
  invitation.acceptedAt = new Date();
  invitation.acceptedBy = req.user._id;
  await invitation.save();

  if (organization) {
    await auditService.record({
      organization: organization._id,
      actor: req.user._id,
      action: invitation.kind === 'organization'
        ? 'organization.invitation_accepted'
        : 'resident.invitation_accepted',
      targetType: invitation.kind === 'organization' ? 'organization' : 'apartment',
      targetId: invitation.kind === 'organization' ? organization._id : apartment._id,
      metadata: { role: invitation.role },
      req
    });
  }

  return success(res, {
    organization: organization ? { _id: organization._id, name: organization.name } : null,
    apartment: apartment
      ? { _id: apartment._id, name: apartment.name, unitLabel: apartment.unitLabel }
      : null,
    role: invitation.role
  }, 'Invitation accepted successfully');
});
