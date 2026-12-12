/**
 * routes/googleAssistantRoutes.js
 * Google Smart Home fulfillment with OAuth account linking.
 */

const express = require('express');
const rateLimit = require('express-rate-limit');

const features = require('../config/features');
const { requireFeature } = require('../middleware/accessMiddleware');
const { voiceAuth } = require('../middleware/voiceAuth');
const googleAssistantController = require('../controllers/google-assistant/fulfilment-handler');

const router = express.Router();

const requireGoogle = requireFeature(
  features.isVoiceGoogleEnabled,
  'VOICE_GOOGLE_DISABLED',
  'Google voice control is not enabled'
);

const googleLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many Google Assistant requests. Try again later.',
    code: 'RATE_LIMITED'
  }
});

/**
 * @openapi
 * /api/google-assistant/fulfillment:
 *   post:
 *     summary: Google Smart Home Fulfillment Handler
 *     tags: [Google Assistant]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               inputs: { type: array, items: { type: object } }
 *     responses:
 *       200: { description: Google Home Fulfillment Intent Response }
 */
router.post(
  '/fulfillment',
  requireGoogle,
  googleLimiter,
  voiceAuth('google'),
  googleAssistantController.googleAssistantFulfillment
);

module.exports = router;
