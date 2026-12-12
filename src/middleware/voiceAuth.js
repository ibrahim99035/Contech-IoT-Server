/**
 * Bearer-token authentication for voice assistant requests.
 *
 * Assistant clouds receive opaque OAuth access tokens from our token endpoint.
 * The token is hashed and resolved to an active link on every request, so
 * revoking a link or user deactivation takes effect immediately.
 */

'use strict';

const VoiceAccountLink = require('../models/VoiceAccountLink');
const voiceTokenService = require('../services/voice/voiceTokenService');
const logger = require('../config/logger');

function unauthorized(res) {
  res.setHeader('WWW-Authenticate', 'Bearer error="invalid_token"');
  return res.status(401).json({
    success: false,
    message: 'Invalid or expired voice token',
    code: 'INVALID_VOICE_TOKEN'
  });
}

function voiceAuth(platform) {
  return async (req, res, next) => {
    try {
      const header = req.headers.authorization || '';
      if (!header.startsWith('Bearer ')) return unauthorized(res);

      const token = header.slice('Bearer '.length).trim();
      if (!token) return unauthorized(res);

      const link = await voiceTokenService.findLinkByAccessToken(token);
      if (!link || link.platform !== platform || !link.user) return unauthorized(res);
      if (!link.user.active) return unauthorized(res);

      req.user = link.user;
      req.voiceLink = link;
      req.voicePlatform = platform;

      // Touch at most once an hour; this is telemetry, not authorization.
      if (!link.lastUsedAt || Date.now() - new Date(link.lastUsedAt).getTime() > 60 * 60 * 1000) {
        VoiceAccountLink.updateOne(
          { _id: link._id },
          { $set: { lastUsedAt: new Date() } }
        ).catch((error) => {
          logger.warn('Failed to update voice link lastUsedAt', { error: error.message });
        });
      }

      return next();
    } catch (error) {
      logger.error('Voice authentication failed', { error: error.message, platform });
      return unauthorized(res);
    }
  };
}

module.exports = { voiceAuth };
