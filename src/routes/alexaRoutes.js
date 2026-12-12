const express = require('express');
const rateLimit = require('express-rate-limit');

const features = require('../config/features');
const { requireFeature } = require('../middleware/accessMiddleware');
const { verifyAlexaRequest } = require('../middleware/alexaVerifier');
const { voiceAuth } = require('../middleware/voiceAuth');
const alexaController = require('../controllers/voice/alexaController');

const router = express.Router();

const requireAlexa = requireFeature(
  features.isVoiceAlexaEnabled,
  'VOICE_ALEXA_DISABLED',
  'Alexa voice control is not enabled'
);

const alexaLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many Alexa requests. Try again later.',
    code: 'RATE_LIMITED'
  }
});

// The raw body is captured by the dedicated parser mounted before the global
// JSON parser (see server.js), because Alexa signs the exact request bytes.
router.post(
  '/',
  requireAlexa,
  alexaLimiter,
  verifyAlexaRequest,
  voiceAuth('alexa'),
  alexaController.alexaHandler
);

module.exports = router;
