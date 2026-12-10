const express = require('express');
const router = express.Router();

const { protect } = require('../middleware/authMiddleware');
const {
  requireOrgManagement,
  requireOrgAccess
} = require('../middleware/accessMiddleware');
const { validate } = require('../middleware/validate');
const {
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
  updatePropertySchema
} = require('../validation/organizationValidation');

const organizationController = require('../controllers/organizations/organizationController');
const memberController = require('../controllers/organizations/memberController');
const unitController = require('../controllers/organizations/unitController');
const residentController = require('../controllers/organizations/residentController');
const propertyController = require('../controllers/organizations/propertyController');
const accessService = require('../services/accessService');
const features = require('../config/features');
const { requireFeature } = require('../middleware/accessMiddleware');

const P = accessService.PERMISSIONS;
const requireOrgInvites = requireFeature(
  features.isOrgInvitesEnabled,
  'ORG_INVITES_DISABLED',
  'Organization invitations are not enabled'
);

// The feature flag must run before auth so a disabled feature is indistinguishable
// from a missing route (404) for every caller, authenticated or not.
router.use(requireOrgManagement, protect);

router.get('/', organizationController.listOrganizations);
router.post('/', validate(createOrganizationSchema), organizationController.createOrganization);

router.get('/:orgId', requireOrgAccess(P.ORG_READ), organizationController.getOrganization);
router.patch('/:orgId', requireOrgAccess(P.ORG_UPDATE), validate(updateOrganizationSchema), organizationController.updateOrganization);
router.delete('/:orgId', requireOrgAccess(P.ORG_DELETE), organizationController.archiveOrganization);
router.get('/:orgId/overview', requireOrgAccess(P.ORG_READ), organizationController.getOverview);
router.get('/:orgId/usage', requireOrgAccess(P.ORG_READ), organizationController.getUsage);
router.get('/:orgId/audit', requireOrgAccess(P.ORG_AUDIT_READ), organizationController.getAuditLog);
router.post('/:orgId/transfer-ownership', requireOrgAccess(P.ORG_TRANSFER), validate(transferOwnershipSchema), organizationController.transferOwnership);

router.get('/:orgId/members', requireOrgAccess(P.ORG_MEMBER_MANAGE), memberController.listMembers);
router.patch('/:orgId/members/:userId', requireOrgAccess(P.ORG_MEMBER_MANAGE), validate(updateOrganizationMemberSchema), memberController.updateMember);
router.delete('/:orgId/members/:userId', requireOrgAccess(P.ORG_MEMBER_MANAGE), memberController.removeMember);
router.get('/:orgId/invitations', requireOrgAccess(P.ORG_MEMBER_MANAGE), memberController.listInvitations);
router.post('/:orgId/invitations', requireOrgAccess(P.ORG_MEMBER_MANAGE), requireOrgInvites, validate(inviteOrganizationMemberSchema), memberController.inviteMember);
router.delete('/:orgId/invitations/:invitationId', requireOrgAccess(P.ORG_MEMBER_MANAGE), memberController.revokeInvitation);

router.get('/:orgId/properties', requireOrgAccess(P.UNIT_READ), propertyController.listProperties);
router.post('/:orgId/properties', requireOrgAccess(P.UNIT_CREATE), validate(createPropertySchema), propertyController.createProperty);
router.get('/:orgId/properties/:propertyId', requireOrgAccess(P.UNIT_READ), propertyController.getProperty);
router.patch('/:orgId/properties/:propertyId', requireOrgAccess(P.UNIT_UPDATE), validate(updatePropertySchema), propertyController.updateProperty);
router.delete('/:orgId/properties/:propertyId', requireOrgAccess(P.UNIT_DELETE), propertyController.archiveProperty);

router.get('/:orgId/apartments', requireOrgAccess(P.UNIT_READ), unitController.listUnits);
router.post('/:orgId/apartments', requireOrgAccess(P.UNIT_CREATE), validate(createUnitSchema), unitController.createUnit);
router.post('/:orgId/apartments/bulk', requireOrgAccess(P.UNIT_CREATE), validate(bulkCreateUnitsSchema), unitController.bulkCreateUnits);
router.get('/:orgId/apartments/:apartmentId', requireOrgAccess(P.UNIT_READ), unitController.getUnit);
router.patch('/:orgId/apartments/:apartmentId', requireOrgAccess(P.UNIT_UPDATE), validate(updateUnitSchema), unitController.updateUnit);
router.delete('/:orgId/apartments/:apartmentId', requireOrgAccess(P.UNIT_DELETE), unitController.deleteUnit);

router.get('/:orgId/apartments/:apartmentId/residents', requireOrgAccess(P.UNIT_READ), residentController.listResidents);
router.post('/:orgId/apartments/:apartmentId/residents/invite', requireOrgAccess(P.RESIDENT_MANAGE), requireOrgInvites, validate(inviteResidentSchema), residentController.inviteResident);
router.patch('/:orgId/apartments/:apartmentId/residents/:userId', requireOrgAccess(P.RESIDENT_MANAGE), validate(updateResidentSchema), residentController.updateResident);
router.delete('/:orgId/apartments/:apartmentId/residents/:userId', requireOrgAccess(P.RESIDENT_MANAGE), residentController.removeResident);

module.exports = router;
