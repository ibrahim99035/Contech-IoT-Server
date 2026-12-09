const express = require('express');
const rateLimit = require('express-rate-limit');
const router = express.Router();

const { protect } = require('../middleware/authMiddleware');
const invitationController = require('../controllers/organizations/invitationController');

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

router.get('/:token', invitationLimiter, invitationController.previewInvitation);
router.post('/:token/accept', invitationLimiter, protect, invitationController.acceptInvitation);

module.exports = router;
