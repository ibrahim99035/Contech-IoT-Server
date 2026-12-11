const asyncHandler = require('express-async-handler');
const siteMetricsService = require('../../services/siteMetricsService');
const { success } = require('../../utils/response');
const { AppError } = require('../../middleware/errorHandler');
const logger = require('../../config/logger');

/**
 * GET /api/public/site-metrics
 * Public, aggregate-only marketing counts. The route is feature-flagged so a
 * deployment can keep the landing section hidden until the numbers are ready.
 */
exports.getSiteMetrics = asyncHandler(async (req, res) => {
  try {
    const data = await siteMetricsService.getSiteMetrics();
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    success(res, data, 'Site metrics retrieved successfully');
  } catch (error) {
    logger.error('Failed to load public site metrics', { error: error.message });
    throw new AppError('Site metrics are temporarily unavailable', 503, 'METRICS_UNAVAILABLE');
  }
});
