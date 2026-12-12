/**
 * Opaque OAuth tokens for voice assistant account linking.
 *
 * Tokens are high-entropy random strings. Only HMAC-SHA256 hashes are stored, so
 * a database read cannot be replayed against the API. Authorization codes are
 * single-use and short-lived.
 */

'use strict';

const crypto = require('crypto');
const VoiceAccountLink = require('../../models/VoiceAccountLink');
const VoiceAuthorizationCode = require('../../models/VoiceAuthorizationCode');
const voiceConfig = require('../../config/voiceConfig');
const { AppError } = require('../../middleware/errorHandler');

function tokenSecret() {
  const secret = voiceConfig.getTokenSecret();
  if (!secret) {
    throw new AppError('Voice token secret is not configured', 500, 'VOICE_NOT_CONFIGURED');
  }
  return secret;
}

function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

function hashToken(token) {
  return crypto.createHmac('sha256', tokenSecret()).update(String(token)).digest('hex');
}

function safeEqual(a, b) {
  const left = crypto.createHash('sha256').update(String(a || '')).digest();
  const right = crypto.createHash('sha256').update(String(b || '')).digest();
  return crypto.timingSafeEqual(left, right);
}

function agentUserIdFor(userId) {
  return String(userId);
}

function refreshExpiry() {
  return new Date(Date.now() + voiceConfig.getRefreshTokenTtlDays() * 24 * 60 * 60 * 1000);
}

function accessExpiry() {
  return new Date(Date.now() + voiceConfig.getAccessTokenTtlSeconds() * 1000);
}

async function issueTokens({ platform, clientId, user, scope }) {
  const accessToken = randomToken();
  const refreshToken = randomToken(48);
  const now = new Date();
  const linkFields = {
    clientId,
    agentUserId: agentUserIdFor(user._id),
    scope: scope || 'voice',
    accessTokenHash: hashToken(accessToken),
    accessTokenExpiresAt: accessExpiry(),
    refreshTokenHash: hashToken(refreshToken),
    refreshTokenExpiresAt: refreshExpiry(),
    status: 'active',
    linkedAt: now,
    revokedAt: null
  };

  // Reuse the active row so the partial unique index cannot race a revoke+create
  // pair. Replacing the hashes invalidates every previously issued token.
  const existing = await VoiceAccountLink.findOne({
    platform,
    user: user._id,
    status: 'active'
  });

  if (existing) {
    existing.set(linkFields);
    await existing.save();
  } else {
    try {
      await VoiceAccountLink.create({ platform, user: user._id, ...linkFields });
    } catch (error) {
      // Two link flows can race past the "no active link" read. The partial
      // unique index picks a winner; let the loser replace the winning row
      // instead of returning a 500.
      if (!error || error.code !== 11000) throw error;
      const concurrent = await VoiceAccountLink.findOne({
        platform,
        user: user._id,
        status: 'active'
      });
      if (!concurrent) throw error;
      concurrent.set(linkFields);
      await concurrent.save();
    }
  }

  // Standard OAuth 2.0 token response field names; Google and Alexa both
  // require snake_case here.
  return {
    access_token: accessToken,
    refresh_token: refreshToken,
    token_type: 'Bearer',
    expires_in: voiceConfig.getAccessTokenTtlSeconds(),
    refresh_expires_in: voiceConfig.getRefreshTokenTtlDays() * 24 * 60 * 60,
    scope: scope || 'voice'
  };
}

async function rotateRefreshToken(refreshToken) {
  if (!refreshToken) return null;
  const refreshTokenHash = hashToken(refreshToken);
  const link = await VoiceAccountLink.findOne({
    refreshTokenHash,
    status: 'active',
    refreshTokenExpiresAt: { $gt: new Date() }
  }).select('+accessTokenHash +refreshTokenHash');

  if (!link) return null;

  const accessToken = randomToken();
  const nextRefreshToken = randomToken(48);
  link.accessTokenHash = hashToken(accessToken);
  link.accessTokenExpiresAt = accessExpiry();
  link.refreshTokenHash = hashToken(nextRefreshToken);
  link.refreshTokenExpiresAt = refreshExpiry();
  link.lastUsedAt = new Date();
  await link.save();

  return {
    access_token: accessToken,
    refresh_token: nextRefreshToken,
    token_type: 'Bearer',
    expires_in: voiceConfig.getAccessTokenTtlSeconds(),
    refresh_expires_in: voiceConfig.getRefreshTokenTtlDays() * 24 * 60 * 60,
    scope: link.scope
  };
}

async function findLinkByAccessToken(accessToken) {
  if (!accessToken) return null;
  return VoiceAccountLink.findOne({
    accessTokenHash: hashToken(accessToken),
    status: 'active',
    accessTokenExpiresAt: { $gt: new Date() }
  })
    .select('+accessTokenHash +refreshTokenHash')
    .populate('user', '-password');
}

async function revokeToken(token) {
  if (!token) return false;
  const hashed = hashToken(token);
  const result = await VoiceAccountLink.updateOne(
    {
      status: 'active',
      $or: [{ accessTokenHash: hashed }, { refreshTokenHash: hashed }]
    },
    { $set: { status: 'revoked', revokedAt: new Date() } }
  );
  return result.modifiedCount > 0;
}

async function revokeLink(linkId) {
  if (!linkId) return false;
  const result = await VoiceAccountLink.updateOne(
    { _id: linkId, status: 'active' },
    { $set: { status: 'revoked', revokedAt: new Date() } }
  );
  return result.modifiedCount > 0;
}

async function createAuthorizationCode({ platform, clientId, redirectUri, user, scope }) {
  const code = randomToken(32);
  await VoiceAuthorizationCode.create({
    codeHash: hashToken(code),
    platform,
    clientId,
    redirectUri,
    user: user._id,
    scope: scope || 'voice',
    expiresAt: new Date(Date.now() + voiceConfig.getAuthorizationCodeTtlSeconds() * 1000)
  });
  return code;
}

async function consumeAuthorizationCode({ code, platform, clientId, redirectUri }) {
  if (!code) return null;
  const codeHash = hashToken(code);
  const now = new Date();

  return VoiceAuthorizationCode.findOneAndUpdate(
    {
      codeHash,
      platform,
      clientId,
      redirectUri,
      usedAt: null,
      expiresAt: { $gt: now }
    },
    { $set: { usedAt: now } },
    { new: true }
  ).select('+codeHash');
}

module.exports = {
  randomToken,
  hashToken,
  safeEqual,
  agentUserIdFor,
  issueTokens,
  rotateRefreshToken,
  findLinkByAccessToken,
  revokeToken,
  revokeLink,
  createAuthorizationCode,
  consumeAuthorizationCode
};
