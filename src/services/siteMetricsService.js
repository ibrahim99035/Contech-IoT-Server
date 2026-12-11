/**
 * Public site metrics.
 *
 * Returns aggregate-only counts for the marketing landing page. Deliberately
 * excludes tenant names, addresses, online/offline status, alerts, and user
 * counts: this endpoint is unauthenticated and must never leak operations.
 *
 * Results are cached for 10 minutes (Redis in production, an in-process value
 * in tests). If the database read fails, the last good value in this process
 * is served rather than inventing a fallback.
 */

'use strict';

const Apartment = require('../models/Apartment');
const Room = require('../models/Room');
const Device = require('../models/Device');
const Organization = require('../models/Organization');
const { getCache, setCache, invalidateCache } = require('../utils/cacheUtils');
const logger = require('../config/logger');

const CACHE_KEY = 'public:site-metrics:v1';
const CACHE_TTL_SECONDS = Number(process.env.PUBLIC_SITE_METRICS_CACHE_TTL_SECONDS || 600);

let testCache = null;
let lastGood = null;

function useRedisCache() {
  return process.env.NODE_ENV !== 'test';
}

async function readCache() {
  if (!useRedisCache()) return testCache;
  return getCache(CACHE_KEY);
}

async function writeCache(value) {
  if (!useRedisCache()) {
    testCache = value;
    return;
  }
  await setCache(CACHE_KEY, value, CACHE_TTL_SECONDS);
}

/**
 * Clear the cached payload. Used by tests and by future write paths that want
 * the public counts to refresh before the TTL expires.
 */
async function clearCache() {
  testCache = null;
  lastGood = null;
  if (useRedisCache()) {
    await invalidateCache(CACHE_KEY);
  }
}

async function countMetrics() {
  const [units, devices, rooms, portfolios] = await Promise.all([
    Apartment.countDocuments({}),
    Device.countDocuments({}),
    Room.countDocuments({}),
    Organization.countDocuments({ status: 'active' })
  ]);

  return [
    { key: 'units', value: units },
    { key: 'devices', value: devices },
    { key: 'rooms', value: rooms },
    { key: 'portfolios', value: portfolios }
  ];
}

async function getSiteMetrics() {
  const cached = await readCache();
  if (cached) {
    lastGood = cached;
    return cached;
  }

  try {
    const payload = {
      metrics: await countMetrics(),
      updatedAt: new Date().toISOString()
    };
    await writeCache(payload);
    lastGood = payload;
    return payload;
  } catch (error) {
    if (lastGood) {
      logger.warn('Serving last good public site metrics after aggregation failure', {
        error: error.message
      });
      return lastGood;
    }
    throw error;
  }
}

module.exports = {
  getSiteMetrics,
  clearCache,
  CACHE_KEY,
  CACHE_TTL_SECONDS
};
