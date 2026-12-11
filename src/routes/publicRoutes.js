const express = require('express');
const rateLimit = require('express-rate-limit');

const features = require('../config/features');
const { requireFeature } = require('../middleware/accessMiddleware');
const siteMetricsController = require('../controllers/public/siteMetricsController');

const router = express.Router();

const publicLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    message: 'Too many requests. Try again later.',
    code: 'RATE_LIMITED'
  }
});

// Check the flag before the limiter so a disabled feature looks like a missing
// route (404) and does not consume a visitor's request budget.
router.get(
  '/site-metrics',
  requireFeature(
    features.isPublicSiteMetricsEnabled,
    'PUBLIC_METRICS_DISABLED',
    'Public site metrics are not enabled'
  ),
  publicLimiter,
  siteMetricsController.getSiteMetrics
);

module.exports = router;
