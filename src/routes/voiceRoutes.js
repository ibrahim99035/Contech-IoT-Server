const express = require('express');
const rateLimit = require('express-rate-limit');

const voiceOAuthController = require('../controllers/voice/voiceOAuthController');

const router = express.Router();

// The consent form posts application/x-www-form-urlencoded. JSON token
// requests are still handled by the global express.json parser.
router.use(express.urlencoded({ extended: false, limit: '16kb' }));

const authorizeLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many linking attempts. Try again later.',
    code: 'RATE_LIMITED'
  }
});

const tokenLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 120,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    error: 'temporarily_unavailable',
    error_description: 'Too many token requests. Try again later.'
  }
});

router.get('/oauth/authorize', authorizeLimiter, voiceOAuthController.authorizePage);
router.post('/oauth/authorize', authorizeLimiter, voiceOAuthController.authorizeSubmit);
router.post('/oauth/token', tokenLimiter, voiceOAuthController.token);
router.post('/oauth/revoke', tokenLimiter, voiceOAuthController.revoke);

module.exports = router;
