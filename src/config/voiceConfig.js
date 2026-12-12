/**
 * Environment-backed configuration for the voice assistant integrations.
 *
 * Secrets live only in env. Nothing here is returned to clients.
 */

'use strict';

const features = require('./features');

const PLATFORMS = Object.freeze({ GOOGLE: 'google', ALEXA: 'alexa' });

function splitList(value) {
  return String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function isPlatformEnabled(platform) {
  if (platform === PLATFORMS.GOOGLE) return features.isVoiceGoogleEnabled();
  if (platform === PLATFORMS.ALEXA) return features.isVoiceAlexaEnabled();
  return false;
}

function getPlatformConfig(platform) {
  if (platform === PLATFORMS.GOOGLE) {
    return {
      platform,
      displayName: 'Google Home',
      clientId: process.env.GOOGLE_HOME_CLIENT_ID || '',
      clientSecret: process.env.GOOGLE_HOME_CLIENT_SECRET || '',
      redirectUris: splitList(process.env.GOOGLE_HOME_REDIRECT_URIS)
    };
  }

  if (platform === PLATFORMS.ALEXA) {
    return {
      platform,
      displayName: 'Amazon Alexa',
      clientId: process.env.ALEXA_CLIENT_ID || '',
      clientSecret: process.env.ALEXA_CLIENT_SECRET || '',
      redirectUris: splitList(process.env.ALEXA_REDIRECT_URIS)
    };
  }

  return null;
}

function findPlatformByClientId(clientId) {
  if (!clientId) return null;
  for (const platform of Object.values(PLATFORMS)) {
    const config = getPlatformConfig(platform);
    if (config && config.clientId && config.clientId === clientId) return platform;
  }
  return null;
}

function isConfigured(platform) {
  const config = getPlatformConfig(platform);
  return Boolean(
    config &&
    isPlatformEnabled(platform) &&
    config.clientId &&
    config.clientSecret &&
    config.redirectUris.length > 0
  );
}

function isRedirectUriAllowed(platform, redirectUri) {
  const config = getPlatformConfig(platform);
  if (!config || !redirectUri) return false;
  return config.redirectUris.includes(redirectUri);
}

function getTokenSecret() {
  return process.env.VOICE_TOKEN_SECRET || process.env.JWT_SECRET || '';
}

function getAccessTokenTtlSeconds() {
  const value = Number(process.env.VOICE_ACCESS_TOKEN_TTL_SECONDS || 3600);
  return Number.isFinite(value) && value > 0 ? value : 3600;
}

function getRefreshTokenTtlDays() {
  const value = Number(process.env.VOICE_REFRESH_TOKEN_TTL_DAYS || 60);
  return Number.isFinite(value) && value > 0 ? value : 60;
}

function getAuthorizationCodeTtlSeconds() {
  const value = Number(process.env.VOICE_AUTH_CODE_TTL_SECONDS || 300);
  return Number.isFinite(value) && value > 0 ? value : 300;
}

function getConsentRequestTtlSeconds() {
  const value = Number(process.env.VOICE_CONSENT_TTL_SECONDS || 600);
  return Number.isFinite(value) && value > 0 ? value : 600;
}

function isAlexaSignatureVerificationEnabled() {
  return String(process.env.ALEXA_SIGNATURE_VERIFICATION_ENABLED ?? 'true').toLowerCase() !== 'false';
}

function getAlexaSkillId() {
  return process.env.ALEXA_SKILL_ID || '';
}

module.exports = {
  PLATFORMS,
  splitList,
  isPlatformEnabled,
  getPlatformConfig,
  findPlatformByClientId,
  isConfigured,
  isRedirectUriAllowed,
  getTokenSecret,
  getAccessTokenTtlSeconds,
  getRefreshTokenTtlDays,
  getAuthorizationCodeTtlSeconds,
  getConsentRequestTtlSeconds,
  isAlexaSignatureVerificationEnabled,
  getAlexaSkillId
};
