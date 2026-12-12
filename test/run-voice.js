/**
 * Voice assistant coverage.
 *
 * Exercises the real HTTP surface end to end: OAuth consent/token linking,
 * Google SYNC/QUERY/EXECUTE/DISCONNECT, Alexa discovery/directives/report state,
 * household permissions, revocation, token secrecy and audit logging.
 *
 * Run: node test/run-voice.js
 */
'use strict';

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const ApartmentMembership = require('../src/models/ApartmentMembership');
const Room = require('../src/models/Room');
const Device = require('../src/models/Device');
const VoiceAccountLink = require('../src/models/VoiceAccountLink');
const VoiceOAuthRequest = require('../src/models/VoiceOAuthRequest');
const VoiceAuthorizationCode = require('../src/models/VoiceAuthorizationCode');
const VoiceAuditLog = require('../src/models/VoiceAuditLog');

const PORT = 5100;
const PASSWORD = 'VoicePass123!';
const GOOGLE_REDIRECT = 'https://oauth-redirect.googleusercontent.com/r/contech-test';
const ALEXA_REDIRECT = 'https://pitangui.amazon.com/api/skill/link/TEST';

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

function assert(name, condition, detail = '') {
  record(name, Boolean(condition), detail);
}

function form(fields) {
  return new URLSearchParams(fields).toString();
}

function requestIdFrom(html) {
  const match = /name="requestId" value="([^"]+)"/.exec(String(html || ''));
  return match ? match[1] : null;
}

async function authorize(platform, clientId, redirectUri, email, password) {
  const page = await request(PORT, 'GET',
    `/api/voice/oauth/authorize?client_id=${encodeURIComponent(clientId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}&response_type=code&state=st-${platform}`);

  const requestId = requestIdFrom(page.body);
  if (!requestId) return { page, requestId: null };

  const submit = await request(PORT, 'POST', '/api/voice/oauth/authorize',
    form({ requestId, email, password, lang: 'en' }));
  return { page, requestId, submit };
}

async function linkPlatform(platform, clientId, clientSecret, redirectUri, email, password) {
  const { page, submit } = await authorize(platform, clientId, redirectUri, email, password);
  if (!submit || submit.statusCode !== 302) return { page, submit, tokens: null };

  const location = new URL(submit.headers.location);
  const code = location.searchParams.get('code');
  if (!code) return { page, submit, tokens: null };

  const tokenResponse = await request(PORT, 'POST', '/api/voice/oauth/token', {
    grant_type: 'authorization_code',
    client_id: clientId,
    client_secret: clientSecret,
    code,
    redirect_uri: redirectUri
  });

  return { page, submit, code, tokens: tokenResponse.body };
}

function googleExecuteBody(deviceId, command, params) {
  return {
    requestId: `exec-${Date.now()}-${Math.random()}`,
    inputs: [{
      intent: 'action.devices.EXECUTE',
      payload: {
        commands: [{
          devices: [{ id: deviceId }],
          execution: [{ command, params }]
        }]
      }
    }]
  };
}

async function main() {
  process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_voice_test';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret';
  process.env.VOICE_TOKEN_SECRET = process.env.VOICE_TOKEN_SECRET || 'test-only-voice-secret';
  process.env.NODE_ENV = 'test';
  process.env.PORT = String(PORT);
  process.env.MQTT_BROKER_URL = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1885';
  process.env.MQTT_ENABLED = 'false';
  process.env.SCHEDULER_ENABLED = 'false';
  process.env.VOICE_GOOGLE_ENABLED = 'false';
  process.env.VOICE_ALEXA_ENABLED = 'false';
  process.env.GOOGLE_HOME_CLIENT_ID = 'google-test-client';
  process.env.GOOGLE_HOME_CLIENT_SECRET = 'google-test-secret';
  process.env.GOOGLE_HOME_REDIRECT_URIS = GOOGLE_REDIRECT;
  process.env.ALEXA_CLIENT_ID = 'alexa-test-client';
  process.env.ALEXA_CLIENT_SECRET = 'alexa-test-secret';
  process.env.ALEXA_REDIRECT_URIS = ALEXA_REDIRECT;
  process.env.ALEXA_SKILL_ID = 'amzn1.ask.skill.test';
  process.env.ALEXA_SIGNATURE_VERIFICATION_ENABLED = 'false';

  try {
    await startServer({ httpPort: PORT, mongoUri: process.env.MONGODB_URI });

    await Promise.all([
      User.deleteMany({}),
      Apartment.deleteMany({}),
      ApartmentMembership.deleteMany({}),
      Room.deleteMany({}),
      Device.deleteMany({}),
      VoiceAccountLink.deleteMany({}),
      VoiceOAuthRequest.deleteMany({}),
      VoiceAuthorizationCode.deleteMany({}),
      VoiceAuditLog.deleteMany({})
    ]);

    const owner = await User.create({
      name: 'Voice Owner', email: 'voice-owner@fixture.com', password: PASSWORD,
      role: 'customer', active: true, emailActivated: true
    });
    const resident = await User.create({
      name: 'Voice Resident', email: 'voice-resident@fixture.com', password: PASSWORD,
      role: 'customer', active: true, emailActivated: true
    });
    const stranger = await User.create({
      name: 'Voice Stranger', email: 'voice-stranger@fixture.com', password: PASSWORD,
      role: 'customer', active: true, emailActivated: true
    });

    const apartment = await Apartment.create({ name: 'Voice Home', creator: owner._id });
    const livingRoom = await Room.create({
      name: 'Living Room', type: 'living_room', creator: owner._id,
      apartment: apartment._id, users: [resident._id]
    });
    const bedroom = await Room.create({
      name: 'Bedroom', type: 'bedroom', creator: owner._id, apartment: apartment._id
    });

    const light = await Device.create({
      name: 'Main Light', type: 'Light', room: livingRoom._id, creator: owner._id,
      users: [resident._id], order: 1, isOnline: true, status: 'off', brightness: 10,
      color: { spectrumRgb: 0xff0000 }, capabilities: { brightness: true, color: true },
      nicknames: ['Living Room Lamp', 'ضوء المعيشة']
    });
    await Device.create({
      name: 'Fan Switch', type: 'switch', room: livingRoom._id, creator: owner._id,
      users: [resident._id], order: 2, isOnline: true, status: 'off'
    });
    const offlineLight = await Device.create({
      name: 'Porch Light', type: 'light', room: livingRoom._id, creator: owner._id,
      users: [resident._id], order: 3, isOnline: false, status: 'off'
    });
    const bedroomLight = await Device.create({
      name: 'Bedroom Light', type: 'light', room: bedroom._id, creator: owner._id,
      order: 1, isOnline: true, status: 'off'
    });
    await Device.create({
      name: 'Thermostat', type: 'thermostat', room: bedroom._id, creator: owner._id,
      order: 2, isOnline: true
    });

    const strangerApartment = await Apartment.create({ name: 'Stranger Home', creator: stranger._id });
    const strangerRoom = await Room.create({
      name: 'Stranger Room', type: 'living_room', creator: stranger._id,
      apartment: strangerApartment._id
    });
    const strangerDevice = await Device.create({
      name: 'Stranger Light', type: 'light', room: strangerRoom._id,
      creator: stranger._id, order: 1, isOnline: true
    });

    await ApartmentMembership.create({
      apartment: apartment._id, user: resident._id, role: 'resident', status: 'active'
    });

    // ── Disabled by default ─────────────────────────────────────────────
    const disabledAuthorize = await request(PORT, 'GET',
      `/api/voice/oauth/authorize?client_id=google-test-client&redirect_uri=${encodeURIComponent(GOOGLE_REDIRECT)}&response_type=code`);
    assert('voice/disabled authorize is 404', disabledAuthorize.statusCode === 404,
      `-> ${disabledAuthorize.statusCode} ${JSON.stringify(disabledAuthorize.body)}`);

    const disabledGoogle = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'r1', inputs: [{ intent: 'action.devices.SYNC' }] }, null);
    assert('voice/disabled google is 404', disabledGoogle.statusCode === 404,
      `-> ${disabledGoogle.statusCode} ${disabledGoogle.body?.code}`);
    assert('voice/disabled google code', disabledGoogle.body?.code === 'VOICE_GOOGLE_DISABLED',
      String(disabledGoogle.body?.code));

    const disabledAlexa = await request(PORT, 'POST', '/api/voice/alexa', { directive: {} }, null);
    assert('voice/disabled alexa is 404', disabledAlexa.statusCode === 404,
      `-> ${disabledAlexa.statusCode} ${disabledAlexa.body?.code}`);

    process.env.VOICE_GOOGLE_ENABLED = 'true';
    process.env.VOICE_ALEXA_ENABLED = 'true';

    // ── OAuth validation ────────────────────────────────────────────────
    const badRedirect = await request(PORT, 'GET',
      `/api/voice/oauth/authorize?client_id=google-test-client&redirect_uri=${encodeURIComponent('https://evil.example/cb')}&response_type=code`);
    assert('oauth/rejects unknown redirect_uri', badRedirect.statusCode === 400,
      `-> ${badRedirect.statusCode} ${badRedirect.body?.error}`);

    const badResponseType = await request(PORT, 'GET',
      `/api/voice/oauth/authorize?client_id=google-test-client&redirect_uri=${encodeURIComponent(GOOGLE_REDIRECT)}&response_type=token`);
    assert('oauth/rejects wrong response_type', badResponseType.statusCode === 400,
      `-> ${badResponseType.statusCode} ${badResponseType.body?.error}`);

    const arabicPage = await request(PORT, 'GET',
      `/api/voice/oauth/authorize?client_id=google-test-client&redirect_uri=${encodeURIComponent(GOOGLE_REDIRECT)}&response_type=code&lang=ar`);
    assert('oauth/consent page is 200', arabicPage.statusCode === 200, `-> ${arabicPage.statusCode}`);
    assert('oauth/consent page is RTL Arabic',
      String(arabicPage.body).includes('dir="rtl"') && String(arabicPage.body).includes('اربط حساب Contech'));

    const failedLogin = await authorize('google', 'google-test-client', GOOGLE_REDIRECT,
      owner.email, 'wrong-password');
    assert('oauth/wrong password is rejected', failedLogin.submit && failedLogin.submit.statusCode === 401,
      `-> ${failedLogin.submit?.statusCode}`);
    assert('oauth/wrong password does not consume request',
      failedLogin.requestId && failedLogin.submit && String(failedLogin.submit.body).includes('requestId'));

    const googleLink = await linkPlatform('google', 'google-test-client', 'google-test-secret',
      GOOGLE_REDIRECT, owner.email, PASSWORD);
    assert('oauth/google link redirects', googleLink.submit && googleLink.submit.statusCode === 302,
      `-> ${googleLink.submit?.statusCode}`);
    assert('oauth/google returns tokens',
      googleLink.tokens && googleLink.tokens.access_token && googleLink.tokens.refresh_token,
      JSON.stringify(googleLink.tokens).slice(0, 120));
    const googleAccess = googleLink.tokens?.access_token;
    const googleRefresh = googleLink.tokens?.refresh_token;

    const reusedCode = await request(PORT, 'POST', '/api/voice/oauth/token', {
      grant_type: 'authorization_code',
      client_id: 'google-test-client',
      client_secret: 'google-test-secret',
      code: googleLink.code,
      redirect_uri: GOOGLE_REDIRECT
    });
    assert('oauth/authorization code is single-use', reusedCode.statusCode === 400 &&
      reusedCode.body?.error === 'invalid_grant', `-> ${reusedCode.statusCode} ${reusedCode.body?.error}`);

    const badSecret = await request(PORT, 'POST', '/api/voice/oauth/token', {
      grant_type: 'refresh_token',
      client_id: 'google-test-client',
      client_secret: 'wrong',
      refresh_token: googleRefresh
    });
    assert('oauth/rejects wrong client secret', badSecret.statusCode === 401,
      `-> ${badSecret.statusCode} ${badSecret.body?.error}`);

    const storedLink = await VoiceAccountLink.findOne({ user: owner._id, platform: 'google', status: 'active' })
      .select('+accessTokenHash +refreshTokenHash');
    assert('oauth/access token is hashed at rest', storedLink && storedLink.accessTokenHash !== googleAccess);
    assert('oauth/refresh token is hashed at rest', storedLink && storedLink.refreshTokenHash !== googleRefresh);
    assert('oauth/no plaintext token fields', storedLink && storedLink.accessToken === undefined &&
      storedLink.refreshToken === undefined);

    // ── Google SYNC / QUERY ─────────────────────────────────────────────
    const sync = await request(PORT, 'POST', '/api/google-assistant/fulfillment', {
      requestId: 'sync-1', inputs: [{ intent: 'action.devices.SYNC' }]
    }, googleAccess);
    assert('google/SYNC returns 200', sync.statusCode === 200, `-> ${sync.statusCode}`);
    const googleDevices = sync.body?.payload?.devices || [];
    const byName = new Map(googleDevices.map((device) => [device.name.name, device]));
    assert('google/SYNC lists four controllable devices', googleDevices.length === 4,
      `count=${googleDevices.length}`);
    assert('google/SYNC excludes thermostat', !byName.has('Thermostat'));
    assert('google/SYNC excludes other users devices', !byName.has('Stranger Light'));
    assert('google/SYNC light has brightness trait',
      byName.get('Main Light')?.traits?.includes('action.devices.traits.Brightness'));
    assert('google/SYNC light has color trait',
      byName.get('Main Light')?.traits?.includes('action.devices.traits.ColorSetting'));
    assert('google/SYNC switch only has on/off',
      byName.get('Fan Switch')?.traits?.length === 1);
    assert('google/SYNC includes Arabic nickname',
      byName.get('Main Light')?.name?.nicknames?.includes('ضوء المعيشة'));
    assert('google/SYNC room hint', byName.get('Main Light')?.roomHint === 'Living Room');

    const query = await request(PORT, 'POST', '/api/google-assistant/fulfillment', {
      requestId: 'query-1',
      inputs: [{
        intent: 'action.devices.QUERY',
        payload: { devices: [{ id: String(light._id) }, { id: String(bedroomLight._id) }, { id: String(strangerDevice._id) }] }
      }]
    }, googleAccess);
    const queried = query.body?.payload?.devices || {};
    assert('google/QUERY online state',
      queried[String(light._id)]?.status === 'SUCCESS' && queried[String(light._id)]?.online === true);
    assert('google/QUERY brightness', queried[String(light._id)]?.brightness === 10);
    assert('google/QUERY color', queried[String(light._id)]?.color?.spectrumRgb === 0xff0000);
    assert('google/QUERY unknown device is deviceNotFound',
      queried[String(strangerDevice._id)]?.errorCode === 'deviceNotFound',
      JSON.stringify(queried[String(strangerDevice._id)]));

    // ── Google EXECUTE ──────────────────────────────────────────────────
    const onResult = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      googleExecuteBody(String(light._id), 'action.devices.commands.OnOff', { on: true }), googleAccess);
    assert('google/EXECUTE on success',
      onResult.body?.payload?.commands?.[0]?.status === 'SUCCESS',
      JSON.stringify(onResult.body?.payload?.commands?.[0]));
    assert('google/EXECUTE persists on',
      (await Device.findById(light._id)).status === 'on');

    const dimResult = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      googleExecuteBody(String(light._id), 'action.devices.commands.BrightnessAbsolute', { brightness: 40 }), googleAccess);
    const dimmed = await Device.findById(light._id);
    assert('google/EXECUTE brightness success',
      dimResult.body?.payload?.commands?.[0]?.status === 'SUCCESS');
    assert('google/EXECUTE brightness persists', dimmed.brightness === 40 && dimmed.status === 'on',
      `brightness=${dimmed.brightness} status=${dimmed.status}`);

    const colorResult = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      googleExecuteBody(String(light._id), 'action.devices.commands.ColorAbsolute',
        { color: { spectrumRgb: 0x00ff00 } }), googleAccess);
    const colored = await Device.findById(light._id);
    assert('google/EXECUTE color success',
      colorResult.body?.payload?.commands?.[0]?.status === 'SUCCESS');
    assert('google/EXECUTE color persists', colored.color?.spectrumRgb === 0x00ff00,
      `rgb=${colored.color?.spectrumRgb}`);

    const offlineResult = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      googleExecuteBody(String(offlineLight._id), 'action.devices.commands.OnOff', { on: true }), googleAccess);
    assert('google/EXECUTE offline is deviceOffline',
      offlineResult.body?.payload?.commands?.[0]?.errorCode === 'deviceOffline',
      JSON.stringify(offlineResult.body?.payload?.commands?.[0]));

    const strangerResult = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      googleExecuteBody(String(strangerDevice._id), 'action.devices.commands.OnOff', { on: true }), googleAccess);
    assert('google/EXECUTE other user device is deviceNotFound',
      strangerResult.body?.payload?.commands?.[0]?.errorCode === 'deviceNotFound');

    // ── Household permissions ───────────────────────────────────────────
    const residentLink = await linkPlatform('google', 'google-test-client', 'google-test-secret',
      GOOGLE_REDIRECT, resident.email, PASSWORD);
    const residentAccess = residentLink.tokens?.access_token;
    assert('google/resident link returns token', Boolean(residentAccess));

    const residentSync = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'sync-resident', inputs: [{ intent: 'action.devices.SYNC' }] }, residentAccess);
    const residentNames = (residentSync.body?.payload?.devices || []).map((device) => device.name.name);
    assert('google/resident sees assigned room devices',
      residentNames.includes('Main Light') && residentNames.includes('Fan Switch'),
      residentNames.join(','));
    assert('google/resident does not see unassigned bedroom',
      !residentNames.includes('Bedroom Light'), residentNames.join(','));

    const residentBedroom = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      googleExecuteBody(String(bedroomLight._id), 'action.devices.commands.OnOff', { on: true }), residentAccess);
    assert('google/resident cannot control unassigned device',
      residentBedroom.body?.payload?.commands?.[0]?.errorCode === 'deviceNotFound');

    // ── Refresh + revocation ────────────────────────────────────────────
    const refreshed = await request(PORT, 'POST', '/api/voice/oauth/token', {
      grant_type: 'refresh_token',
      client_id: 'google-test-client',
      client_secret: 'google-test-secret',
      refresh_token: googleRefresh
    });
    assert('oauth/refresh rotates tokens',
      refreshed.statusCode === 200 && refreshed.body?.access_token && refreshed.body?.refresh_token,
      `-> ${refreshed.statusCode}`);
    const rotatedAccess = refreshed.body?.access_token;

    const oldAccess = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'old', inputs: [{ intent: 'action.devices.SYNC' }] }, googleAccess);
    assert('oauth/old access token is invalid after refresh', oldAccess.statusCode === 401,
      `-> ${oldAccess.statusCode}`);

    const reusedRefresh = await request(PORT, 'POST', '/api/voice/oauth/token', {
      grant_type: 'refresh_token',
      client_id: 'google-test-client',
      client_secret: 'google-test-secret',
      refresh_token: googleRefresh
    });
    assert('oauth/old refresh token is invalid after rotation', reusedRefresh.statusCode === 400,
      `-> ${reusedRefresh.statusCode}`);

    const revoke = await request(PORT, 'POST', '/api/voice/oauth/revoke', {
      client_id: 'google-test-client',
      client_secret: 'google-test-secret',
      token: rotatedAccess
    });
    assert('oauth/revoke returns 200', revoke.statusCode === 200, `-> ${revoke.statusCode}`);

    const revokedAccess = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'revoked', inputs: [{ intent: 'action.devices.SYNC' }] }, rotatedAccess);
    assert('oauth/revoked token is rejected', revokedAccess.statusCode === 401,
      `-> ${revokedAccess.statusCode}`);

    // ── Alexa ───────────────────────────────────────────────────────────
    const alexaLink = await linkPlatform('alexa', 'alexa-test-client', 'alexa-test-secret',
      ALEXA_REDIRECT, owner.email, PASSWORD);
    const alexaAccess = alexaLink.tokens?.access_token;
    assert('alexa/link returns token', Boolean(alexaAccess));

    const discovery = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: {
        header: { namespace: 'Alexa.Discovery', name: 'Discover', messageId: 'd1', payloadVersion: '3' },
        payload: {}
      }
    }, alexaAccess);
    const endpoints = discovery.body?.event?.payload?.endpoints || [];
    const lightEndpoint = endpoints.find((endpoint) => endpoint.friendlyName === 'Main Light');
    assert('alexa/discovery returns 200', discovery.statusCode === 200, `-> ${discovery.statusCode}`);
    assert('alexa/discovery lists four endpoints', endpoints.length === 4, `count=${endpoints.length}`);
    assert('alexa/discovery light has color capability',
      lightEndpoint?.capabilities?.some((capability) => capability.interface === 'Alexa.ColorController'));
    assert('alexa/discovery excludes thermostat', !endpoints.some((e) => e.friendlyName === 'Thermostat'));

    const alexaOn = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: {
        header: {
          namespace: 'Alexa.PowerController', name: 'TurnOn', messageId: 'a1',
          correlationToken: 'corr-1', payloadVersion: '3'
        },
        endpoint: { endpointId: String(light._id) },
        payload: {}
      }
    }, alexaAccess);
    const powerProperty = (alexaOn.body?.context?.properties || [])
      .find((property) => property.namespace === 'Alexa.PowerController');
    assert('alexa/TurnOn response powerState ON', powerProperty?.value === 'ON',
      JSON.stringify(powerProperty));
    assert('alexa/TurnOn persists on', (await Device.findById(light._id)).status === 'on');

    const alexaBrightness = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: {
        header: {
          namespace: 'Alexa.BrightnessController', name: 'SetBrightness', messageId: 'a2',
          correlationToken: 'corr-2', payloadVersion: '3'
        },
        endpoint: { endpointId: String(light._id) },
        payload: { brightness: 25 }
      }
    }, alexaAccess);
    const brightnessProperty = (alexaBrightness.body?.context?.properties || [])
      .find((property) => property.namespace === 'Alexa.BrightnessController');
    assert('alexa/SetBrightness response', brightnessProperty?.value === 25,
      JSON.stringify(brightnessProperty));
    assert('alexa/SetBrightness persists', (await Device.findById(light._id)).brightness === 25);

    const alexaColor = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: {
        header: {
          namespace: 'Alexa.ColorController', name: 'SetColor', messageId: 'a3',
          correlationToken: 'corr-3', payloadVersion: '3'
        },
        endpoint: { endpointId: String(light._id) },
        payload: { color: { hue: 240, saturation: 1, brightness: 1 } }
      }
    }, alexaAccess);
    assert('alexa/SetColor returns 200', alexaColor.statusCode === 200, `-> ${alexaColor.statusCode}`);
    const coloredByAlexa = await Device.findById(light._id);
    assert('alexa/SetColor persists blue', coloredByAlexa.color?.spectrumRgb === 0x0000ff,
      `rgb=${coloredByAlexa.color?.spectrumRgb}`);

    const report = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: {
        header: {
          namespace: 'Alexa', name: 'ReportState', messageId: 'a4',
          correlationToken: 'corr-4', payloadVersion: '3'
        },
        endpoint: { endpointId: String(light._id) },
        payload: {}
      }
    }, alexaAccess);
    const reportPower = (report.body?.context?.properties || [])
      .find((property) => property.namespace === 'Alexa.PowerController');
    assert('alexa/ReportState returns power', reportPower?.value === 'ON');

    const alexaOffline = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: {
        header: {
          namespace: 'Alexa.PowerController', name: 'TurnOff', messageId: 'a5',
          correlationToken: 'corr-5', payloadVersion: '3'
        },
        endpoint: { endpointId: String(offlineLight._id) },
        payload: {}
      }
    }, alexaAccess);
    assert('alexa/offline returns ENDPOINT_UNREACHABLE',
      alexaOffline.body?.event?.payload?.type === 'ENDPOINT_UNREACHABLE',
      JSON.stringify(alexaOffline.body?.event?.payload));

    // ── Signature verification and no-auth ─────────────────────────────
    process.env.ALEXA_SIGNATURE_VERIFICATION_ENABLED = 'true';
    const invalidSignature = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: { header: { namespace: 'Alexa.Discovery', name: 'Discover', messageId: 'x', payloadVersion: '3' } }
    }, alexaAccess, {
      signaturecertchainurl: 'https://evil.example/cert.pem',
      'signature-128': 'AAAA'
    });
    assert('alexa/rejects invalid certificate URL', invalidSignature.statusCode === 401,
      `-> ${invalidSignature.statusCode}`);
    process.env.ALEXA_SIGNATURE_VERIFICATION_ENABLED = 'false';

    const noAuthGoogle = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'na', inputs: [{ intent: 'action.devices.SYNC' }] }, null);
    assert('google/requires voice token', noAuthGoogle.statusCode === 401,
      `-> ${noAuthGoogle.statusCode}`);

    const noAuthAlexa = await request(PORT, 'POST', '/api/voice/alexa', {
      directive: { header: { namespace: 'Alexa.Discovery', name: 'Discover', messageId: 'x', payloadVersion: '3' } }
    }, null);
    assert('alexa/requires voice token', noAuthAlexa.statusCode === 401,
      `-> ${noAuthAlexa.statusCode}`);

    // ── Audit + disconnect ──────────────────────────────────────────────
    const auditSuccess = await VoiceAuditLog.countDocuments({ platform: 'google', result: 'success' });
    const auditError = await VoiceAuditLog.countDocuments({ platform: 'google', result: 'error' });
    assert('audit/logs successful commands', auditSuccess > 0, `count=${auditSuccess}`);
    assert('audit/logs failed commands', auditError > 0, `count=${auditError}`);

    const disconnect = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'disconnect', inputs: [{ intent: 'action.devices.DISCONNECT' }] }, residentAccess);
    assert('google/DISCONNECT returns 200', disconnect.statusCode === 200,
      `-> ${disconnect.statusCode}`);

    const afterDisconnect = await request(PORT, 'POST', '/api/google-assistant/fulfillment',
      { requestId: 'after-disconnect', inputs: [{ intent: 'action.devices.SYNC' }] }, residentAccess);
    assert('google/DISCONNECT revokes the token', afterDisconnect.statusCode === 401,
      `-> ${afterDisconnect.statusCode}`);
  } catch (error) {
    record('test harness', false, error.stack || error.message);
  } finally {
    try {
      await stopServer();
    } catch {
      // ignore shutdown errors
    }
  }

  console.log(results.join('\n'));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

if (require.main === module) {
  main();
}
