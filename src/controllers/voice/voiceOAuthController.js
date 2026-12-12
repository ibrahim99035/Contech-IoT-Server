/**
 * OAuth 2.0 account linking for voice assistants.
 *
 * The authorize page is a small server-rendered login/consent form. It uses a
 * random requestId bound to the client, redirect URI and state, so the form
 * cannot be tampered with. Tokens are issued by voiceTokenService and stored
 * only as hashes.
 */

'use strict';

const crypto = require('crypto');
const bcrypt = require('bcryptjs');
const User = require('../../models/User');
const VoiceOAuthRequest = require('../../models/VoiceOAuthRequest');
const voiceConfig = require('../../config/voiceConfig');
const voiceTokenService = require('../../services/voice/voiceTokenService');
const logger = require('../../config/logger');

// Fixed bcrypt hash used only to equalise timing for unknown emails. The
// plaintext is a throwaway string and grants access to nothing.
const DUMMY_PASSWORD_HASH = '$2b$10$gEtLPje1GS54lkxTbhkdb.f1U6IJJCGTa0/jTP./kdNp0ghLk.rhW';

const COPY = {
  en: {
    dir: 'ltr',
    title: 'Connect your Contech account',
    lead: 'Sign in to let this assistant control your smart home.',
    email: 'Email',
    passLabel: 'Password',
    submit: 'Connect',
    consent: (platform) => `Allow ${platform} to see and control the lights and switches this Contech account can access.`,
    error: 'Invalid email or password.',
    expiry: 'This linking request has expired. Start again from the assistant app.',
    note: 'Your password is never shared with the assistant.'
  },
  ar: {
    dir: 'rtl',
    title: 'اربط حساب Contech',
    lead: 'سجّل الدخول للسماح لهذا المساعد بالتحكم في منزلك الذكي.',
    email: 'البريد الإلكتروني',
    passLabel: 'كلمة المرور',
    submit: 'ربط الحساب',
    consent: (platform) => `اسمح لـ ${platform} برؤية والتحكم في الإضاءة والمفاتيح التي يستطيع هذا الحساب الوصول إليها.`,
    error: 'البريد الإلكتروني أو كلمة المرور غير صحيحة.',
    expiry: 'انتهت صلاحية طلب الربط. ابدأ من جديد من تطبيق المساعد.',
    note: 'لا تتم مشاركة كلمة المرور مع المساعد.'
  }
};

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pickLanguage(value) {
  return String(value || '').toLowerCase().startsWith('ar') ? 'ar' : 'en';
}

function requestLanguage(req) {
  if (req.body && req.body.lang) return pickLanguage(req.body.lang);
  if (req.query && req.query.lang) return pickLanguage(req.query.lang);
  return pickLanguage(req.headers['accept-language']);
}

function pageHeaders(res) {
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'"
  );
}

function renderPage(res, { platformName, requestId, scope, lang, error, status = 200 }) {
  const copy = COPY[lang] || COPY.en;
  pageHeaders(res);

  const errorHtml = error ? `<p class="error" role="alert">${escapeHtml(error)}</p>` : '';
  const scopeHtml = scope && scope !== 'voice'
    ? `<p class="scope">${escapeHtml(scope)}</p>`
    : '';

  return res.status(status).send(`<!doctype html>
<html lang="${lang}" dir="${copy.dir}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="robots" content="noindex,nofollow">
  <title>${escapeHtml(copy.title)}</title>
  <style>
    :root { color-scheme: light; }
    * { box-sizing: border-box; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
      background: #f4f7fb; color: #10233f;
      font-family: system-ui, -apple-system, "Segoe UI", Tahoma, Arial, sans-serif; }
    main { width: 100%; max-width: 420px; background: #fff; border: 1px solid #dbe4f0;
      border-radius: 20px; padding: 28px; box-shadow: 0 18px 50px rgba(16,35,63,.08); }
    h1 { margin: 0 0 8px; font-size: 22px; line-height: 1.3; }
    p { line-height: 1.6; margin: 0 0 16px; }
    .lead { color: #52637a; }
    .consent { background: #f4f7fb; border-radius: 12px; padding: 12px 14px; color: #10233f; }
    label { display: block; margin: 14px 0 6px; font-weight: 700; font-size: 14px; }
    input { width: 100%; padding: 12px 14px; border: 1px solid #c7d3e3; border-radius: 10px;
      font: inherit; background: #fff; color: inherit; }
    input:focus { outline: 2px solid #2d6cdf; outline-offset: 1px; border-color: #2d6cdf; }
    button { width: 100%; margin-top: 20px; padding: 13px 16px; border: 0; border-radius: 999px;
      background: #10233f; color: #fff; font: inherit; font-weight: 800; cursor: pointer; }
    button:hover { background: #1e3a63; }
    .error { color: #a4262c; background: #fdecec; border-radius: 10px; padding: 10px 12px; }
    .note { color: #6b7a8d; font-size: 12px; margin: 14px 0 0; }
    .scope { color: #52637a; font-size: 13px; }
  </style>
</head>
<body>
  <main>
    <h1>${escapeHtml(copy.title)}</h1>
    <p class="lead">${escapeHtml(copy.lead)}</p>
    <p class="consent">${escapeHtml(copy.consent(platformName))}</p>
    ${scopeHtml}
    ${errorHtml}
    <form method="post" action="/api/voice/oauth/authorize" autocomplete="on">
      <input type="hidden" name="requestId" value="${escapeHtml(requestId)}">
      <input type="hidden" name="lang" value="${escapeHtml(lang)}">
      <label for="email">${escapeHtml(copy.email)}</label>
      <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
      <label for="password">${escapeHtml(copy.passLabel)}</label>
      <input id="password" name="password" type="password" autocomplete="current-password" required maxlength="200">
      <button type="submit">${escapeHtml(copy.submit)}</button>
    </form>
    <p class="note">${escapeHtml(copy.note)}</p>
  </main>
</body>
</html>`);
}

function oauthError(res, status, error, description) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  return res.status(status).json({ error, error_description: description });
}

function clientConfigFor(platform) {
  if (!platform || !voiceConfig.isPlatformEnabled(platform) || !voiceConfig.isConfigured(platform)) {
    return null;
  }
  return voiceConfig.getPlatformConfig(platform);
}

async function authorizePage(req, res) {
  const { client_id: clientId, redirect_uri: redirectUri, response_type: responseType } = req.query;
  const platform = voiceConfig.findPlatformByClientId(clientId);
  const config = clientConfigFor(platform);

  if (!config) {
    return oauthError(res, 404, 'invalid_client', 'Unknown or disabled voice platform');
  }
  if (responseType !== 'code') {
    return oauthError(res, 400, 'unsupported_response_type', 'Only response_type=code is supported');
  }
  if (!voiceConfig.isRedirectUriAllowed(platform, redirectUri)) {
    return oauthError(res, 400, 'invalid_request', 'redirect_uri is not allowed');
  }
  if (req.query.state && String(req.query.state).length > 512) {
    return oauthError(res, 400, 'invalid_request', 'state is too long');
  }

  const scope = String(req.query.scope || 'voice').slice(0, 200);
  const requestId = crypto.randomBytes(24).toString('hex');
  await VoiceOAuthRequest.create({
    requestId,
    platform,
    clientId: config.clientId,
    redirectUri,
    state: req.query.state ? String(req.query.state) : undefined,
    scope,
    expiresAt: new Date(Date.now() + voiceConfig.getConsentRequestTtlSeconds() * 1000)
  });

  return renderPage(res, {
    platformName: config.displayName,
    requestId,
    scope,
    lang: requestLanguage(req)
  });
}

async function authorizeSubmit(req, res) {
  const lang = requestLanguage(req);
  const requestId = String(req.body.requestId || '');
  const pending = requestId ? await VoiceOAuthRequest.findOne({ requestId }) : null;

  if (!pending || pending.consumedAt || pending.expiresAt.getTime() <= Date.now()) {
    return renderPage(res, {
      platformName: 'Contech',
      requestId,
      lang,
      error: COPY[lang].expiry,
      status: 400
    });
  }

  const config = clientConfigFor(pending.platform);
  if (!config || !voiceConfig.isRedirectUriAllowed(pending.platform, pending.redirectUri)) {
    return renderPage(res, {
      platformName: 'Contech',
      requestId,
      lang,
      error: COPY[lang].expiry,
      status: 400
    });
  }

  const email = String(req.body.email || '').trim();
  const password = String(req.body.password || '');
  if (!email || !password) {
    return renderPage(res, {
      platformName: config.displayName,
      requestId,
      scope: pending.scope,
      lang,
      error: COPY[lang].error,
      status: 400
    });
  }

  const user = await User.findOne({
    email: { $regex: `^${escapeRegExp(email)}$`, $options: 'i' }
  });

  // Always run a bcrypt comparison so a missing account does not answer
  // noticeably faster than a wrong password.
  const passwordOk = user
    ? await user.matchPassword(password)
    : await bcrypt.compare(password, DUMMY_PASSWORD_HASH);
  if (!user || !user.active || !passwordOk) {
    return renderPage(res, {
      platformName: config.displayName,
      requestId,
      scope: pending.scope,
      lang,
      error: COPY[lang].error,
      status: 401
    });
  }

  const consumed = await VoiceOAuthRequest.findOneAndUpdate(
    { _id: pending._id, consumedAt: null, expiresAt: { $gt: new Date() } },
    { $set: { consumedAt: new Date() } },
    { new: true }
  );
  if (!consumed) {
    return renderPage(res, {
      platformName: config.displayName,
      requestId,
      lang,
      error: COPY[lang].expiry,
      status: 400
    });
  }

  const code = await voiceTokenService.createAuthorizationCode({
    platform: pending.platform,
    clientId: pending.clientId,
    redirectUri: pending.redirectUri,
    user,
    scope: pending.scope
  });

  const target = new URL(pending.redirectUri);
  target.searchParams.set('code', code);
  if (pending.state) target.searchParams.set('state', pending.state);

  logger.info('Voice account link authorized', {
    platform: pending.platform,
    userId: String(user._id)
  });

  res.setHeader('Cache-Control', 'no-store, max-age=0');
  return res.redirect(302, target.toString());
}

async function token(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');

  const grantType = req.body.grant_type;
  const clientId = req.body.client_id;
  const clientSecret = req.body.client_secret;
  const platform = voiceConfig.findPlatformByClientId(clientId);
  const config = clientConfigFor(platform);

  if (!config || !voiceTokenService.safeEqual(clientSecret, config.clientSecret)) {
    return oauthError(res, 401, 'invalid_client', 'Invalid client credentials');
  }

  if (grantType === 'authorization_code') {
    if (!req.body.code || !req.body.redirect_uri) {
      return oauthError(res, 400, 'invalid_request', 'code and redirect_uri are required');
    }
    if (!voiceConfig.isRedirectUriAllowed(platform, req.body.redirect_uri)) {
      return oauthError(res, 400, 'invalid_request', 'redirect_uri is not allowed');
    }

    const record = await voiceTokenService.consumeAuthorizationCode({
      code: req.body.code,
      platform,
      clientId: config.clientId,
      redirectUri: req.body.redirect_uri
    });
    if (!record) {
      return oauthError(res, 400, 'invalid_grant', 'Authorization code is invalid or expired');
    }

    const user = await User.findById(record.user);
    if (!user || !user.active) {
      return oauthError(res, 400, 'invalid_grant', 'Account is not available');
    }

    const tokens = await voiceTokenService.issueTokens({
      platform,
      clientId: config.clientId,
      user,
      scope: record.scope
    });

    logger.info('Voice tokens issued', { platform, userId: String(user._id) });
    return res.status(200).json(tokens);
  }

  if (grantType === 'refresh_token') {
    const tokens = await voiceTokenService.rotateRefreshToken(req.body.refresh_token);
    if (!tokens) {
      return oauthError(res, 400, 'invalid_grant', 'Refresh token is invalid or expired');
    }
    return res.status(200).json(tokens);
  }

  return oauthError(res, 400, 'unsupported_grant_type', 'Unsupported grant_type');
}

async function revoke(req, res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  const clientId = req.body.client_id;
  if (clientId) {
    const platform = voiceConfig.findPlatformByClientId(clientId);
    const config = clientConfigFor(platform);
    if (!config || !voiceTokenService.safeEqual(req.body.client_secret, config.clientSecret)) {
      return oauthError(res, 401, 'invalid_client', 'Invalid client credentials');
    }
  }

  if (req.body.token) {
    await voiceTokenService.revokeToken(req.body.token);
  }
  return res.status(200).json({ success: true });
}

module.exports = {
  authorizePage,
  authorizeSubmit,
  token,
  revoke,
  renderPage,
  escapeHtml
};
