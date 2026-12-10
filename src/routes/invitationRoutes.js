const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const { protect } = require('../middleware/authMiddleware');
const { requireFeature } = require('../middleware/accessMiddleware');
const features = require('../config/features');
const invitationController = require('../controllers/organizations/invitationController');

const requireOrgInvites = requireFeature(
  features.isOrgInvitesEnabled,
  'ORG_INVITES_DISABLED',
  'Organization invitations are not enabled'
);

const invitationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many invitation attempts. Try again later.',
    code: 'RATE_LIMITED'
  }
});

router.get('/:token', requireOrgInvites, invitationLimiter, invitationController.previewInvitation);
router.post('/:token/accept', requireOrgInvites, invitationLimiter, protect, invitationController.acceptInvitation);

module.exports = router;
