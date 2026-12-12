/**
 * Environment-backed feature flags for the landlord management layer.
 * Existing credential flags stay in their own modules and are intentionally
 * not touched here.
 */
function envFlag(name, defaultValue = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === null || raw === '') return defaultValue;
  return String(raw).toLowerCase() === 'true';
}

module.exports = {
  isOrgManagementEnabled: () => envFlag('ORG_MANAGEMENT_ENABLED', false),
  isOrgBillingEnabled: () => envFlag('ORG_BILLING_ENABLED', false),
  isOrgInvitesEnabled: () => envFlag('ORG_INVITES_ENABLED', false),
  // Public, aggregate-only marketing metrics. No tenant names, addresses,
  // online status, alerts, or user counts are ever exposed.
  isPublicSiteMetricsEnabled: () => envFlag('PUBLIC_SITE_METRICS_ENABLED', false),
  // Voice assistant integrations. Off by default; each platform can be enabled
  // independently once its account-linking credentials are configured.
  isVoiceGoogleEnabled: () => envFlag('VOICE_GOOGLE_ENABLED', false),
  isVoiceAlexaEnabled: () => envFlag('VOICE_ALEXA_ENABLED', false),
  returnInviteToken: () => envFlag('ORG_INVITE_RETURN_TOKEN', process.env.NODE_ENV !== 'production')
};
