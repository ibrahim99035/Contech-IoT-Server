/**
 * Encrypted local-key regression suite.
 *
 * Covers:
 *   - Room storage fields and response/AdminJS hiding
 *   - AES-256-GCM helper roundtrip, AAD binding, tamper detection, key rotation
 *   - PUT/GET route auth matrix, validation, optimistic concurrency, no-store
 *   - board re-pair cleanup, device mismatch refusal, room deletion cleanup
 *   - startup env validation and rate limiting on both routes
 *   - one-time offlineId cleanup script
 *
 * Usage: npm run test:room-local-key
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const PORT = 5102;
const MONGO = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_room_local_key_test';
const PASSWORD = 'TestPass123!';
const KEY_ID_1 = 1;
const KEY_ID_2 = 2;
const ENC_KEY_1 = crypto.randomBytes(32).toString('hex');
const ENC_KEY_2 = crypto.randomBytes(32).toString('hex');

process.env.MONGODB_URI = MONGO;
process.env.JWT_SECRET = 'room_local_key_test_secret';
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.MQTT_ENABLED = 'false';
process.env.ROOM_SECRET_GENERATION_ENABLED = 'false';
process.env.LOCAL_KEY_ENABLED = 'true';
process.env.LOCAL_KEY_ENC_KEYS = JSON.stringify({
  [KEY_ID_1]: ENC_KEY_1,
  [KEY_ID_2]: ENC_KEY_2
});
process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID = String(KEY_ID_1);
process.env.LOCAL_KEY_RATE_LIMIT_MAX = '10';

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const { SubscriptionPlan, Subscription } = require('../src/models/subscriptionSystemModels');
const seedSubscriptionLimits = require('../src/scripts/seedSubscriptionLimits');
const {
  isValidLocalKey,
  encryptLocalKey,
  decryptLocalKey,
  validateLocalKeyEnv
} = require('../src/utils/localKey');

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

function expectThrow(fn, code) {
  try {
    fn();
    return false;
  } catch (error) {
    return !code || error.code === code;
  }
}

async function check(name, method, path, body, token, expect, extraHeaders = {}) {
  let response;
  try {
    response = await request(PORT, method, path, body, token, extraHeaders);
  } catch (error) {
    record(name, false, `request error: ${error.message}`);
    return null;
  }

  const ok = Array.isArray(expect) ? expect.includes(response.statusCode) : response.statusCode === expect;
  record(name, ok, `-> ${response.statusCode}${ok ? '' : ` (expected ${expect})`}`);
  return response;
}

async function main() {
  await startServer({ httpPort: PORT, mongoUri: MONGO });
  await Promise.all([
    User.deleteMany({}),
    Apartment.deleteMany({}),
    Room.deleteMany({}),
    SubscriptionPlan.deleteMany({}),
    Subscription.deleteMany({})
  ]);
  await seedSubscriptionLimits();

  const creator = await User.create({
    name: 'Local Key Creator',
    email: 'local-key-creator@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });
  const member = await User.create({
    name: 'Local Key Member',
    email: 'local-key-member@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });
  await User.create({
    name: 'Local Key Outsider',
    email: 'local-key-outsider@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });

  const login = async (email) => {
    const response = await request(PORT, 'POST', '/api/auth/login', { email, password: PASSWORD });
    return response.body && response.body.data && (response.body.data.token || response.body.data.accessToken);
  };
  const creatorToken = await login('local-key-creator@test.com');
  const memberToken = await login('local-key-member@test.com');
  const outsiderToken = await login('local-key-outsider@test.com');

  const gold = await SubscriptionPlan.findOne({ name: 'gold' });
  await Subscription.create({
    user: creator._id,
    subscriptionPlan: gold._id,
    status: 'active',
    startDate: new Date()
  });

  const apartment = await Apartment.create({
    name: 'Local Key Apartment',
    creator: creator._id,
    members: [creator._id, member._id]
  });
  const room = await Room.create({
    name: 'Local Key Room',
    type: 'bedroom',
    apartment: apartment._id,
    creator: creator._id,
    users: [creator._id, member._id]
  });
  const deviceId = room.esp_id;
  const roomId = String(room._id);
  const lk1 = crypto.randomBytes(32).toString('hex');

  // Storage schema and hiding.
  const schemaFields = ['localKey', 'localKeyDeviceId', 'localKeyVersion', 'localKeyUpdatedAt', 'localKeyUpdatedBy'];
  record('Room schema defines all local-key storage fields',
    schemaFields.every((field) => Boolean(Room.schema.path(field))),
    `fields=${schemaFields.join(',')}`);

  const adminJsSource = fs.readFileSync(path.join(__dirname, '..', 'src', 'config', 'adminjs.js'), 'utf8');
  record('AdminJS hides every local-key storage field',
    schemaFields.every((field) => new RegExp(`${field}:\\s*\\{\\s*isVisible:\\s*false`).test(adminJsSource)),
    'adminjs.js localKey visibility');

  // Helper validation and crypto tests.
  record('lk validation accepts 64 lowercase hex only',
    isValidLocalKey(lk1)
      && !isValidLocalKey(lk1.toUpperCase())
      && !isValidLocalKey(lk1.slice(1))
      && !isValidLocalKey('z'.repeat(64)),
    `length=${lk1.length}`);
  record('startup env validation accepts a complete local-key config',
    validateLocalKeyEnv().length === 0,
    `errors=${validateLocalKeyEnv().length}`);

  const savedActive = process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID;
  process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID = '99';
  record('startup env validation reports missing active key ID',
    validateLocalKeyEnv().some((error) => error.includes('LOCAL_KEY_ENC_ACTIVE_KEY_ID')),
    validateLocalKeyEnv().join('; '));
  process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID = savedActive;

  const envelope = encryptLocalKey({ lk: lk1, roomId, deviceId });
  record('encrypted envelope does not contain plaintext lk',
    typeof envelope === 'string' && envelope.length > 40 && !envelope.includes(lk1),
    `envelopeLength=${envelope.length}`);
  record('decrypt roundtrips the local key',
    decryptLocalKey({ envelope, roomId, deviceId }) === lk1);
  record('wrong room ID fails AAD decryption',
    expectThrow(() => decryptLocalKey({ envelope, roomId: new Room()._id.toString(), deviceId }), 'LOCAL_KEY_DECRYPT_FAILED'));
  record('wrong device_id fails AAD decryption',
    expectThrow(() => decryptLocalKey({ envelope, roomId, deviceId: 'esp_wrong' }), 'LOCAL_KEY_DECRYPT_FAILED'));
  const tampered = Buffer.from(envelope, 'base64');
  tampered[tampered.length - 1] ^= 1;
  record('tampered envelope fails decryption',
    expectThrow(() => decryptLocalKey({ envelope: tampered.toString('base64'), roomId, deviceId }), 'LOCAL_KEY_DECRYPT_FAILED'));

  // Auth and validation matrix for PUT.
  await check('PUT local-key rejects unauthenticated request', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk1, expectedVersion: 0 }, null, 401);
  await check('PUT local-key rejects user without room access', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk1, expectedVersion: 0 }, outsiderToken, 404);
  await check('PUT local-key requires CREDENTIAL_ROTATE', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk1, expectedVersion: 0 }, memberToken, 403);
  await check('PUT local-key rejects malformed lk', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk1.toUpperCase(), expectedVersion: 0 }, creatorToken, 400);
  await check('PUT local-key rejects mismatched device_id', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: `esp_${new Room()._id}`, lk: lk1, expectedVersion: 0 }, creatorToken, 400);

  const put = await check('PUT local-key saves encrypted key and returns version 1', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk1, expectedVersion: 0 }, creatorToken, 200);
  record('PUT response omits key material and reports version',
    Boolean(put && put.body && put.body.data)
      && put.body.data.version === 1
      && put.body.data.device_id === deviceId
      && put.body.data.lk === undefined,
    put && put.body ? JSON.stringify(put.body.data) : 'no body');

  const stored = await Room.findById(roomId);
  record('Room stores encrypted localKey and binding metadata',
    Boolean(stored)
      && typeof stored.localKey === 'string'
      && stored.localKey !== lk1
      && stored.localKeyDeviceId === deviceId
      && stored.localKeyVersion === 1
      && stored.localKeyUpdatedAt instanceof Date
      && String(stored.localKeyUpdatedBy) === String(creator._id),
    stored ? `version=${stored.localKeyVersion}` : 'missing room');
  const serialized = stored ? stored.toJSON() : {};
  record('Room toJSON hides every local-key field',
    schemaFields.every((field) => serialized[field] === undefined),
    `jsonKeys=${Object.keys(serialized).filter((key) => key.startsWith('localKey')).join(',')}`);

  // GET behavior.
  const getCreator = await check('GET local-key succeeds for creator', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, creatorToken, 200);
  record('GET returns decrypted lk, device_id, and version',
    Boolean(getCreator && getCreator.body && getCreator.body.data)
      && getCreator.body.data.lk === lk1
      && getCreator.body.data.device_id === deviceId
      && getCreator.body.data.version === 1
      && getCreator.body.data.roomId === roomId,
    getCreator && getCreator.body ? `version=${getCreator.body.data.version}` : 'no body');
  record('GET sets Cache-Control no-store and Pragma no-cache',
    Boolean(getCreator && getCreator.headers)
      && String(getCreator.headers['cache-control'] || '').includes('no-store')
      && String(getCreator.headers.pragma || '').includes('no-cache'),
    getCreator ? `cache=${getCreator.headers['cache-control']}` : 'no headers');
  const getMember = await check('GET local-key succeeds for room member', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, memberToken, 200);
  record('member receives the same lk',
    Boolean(getMember && getMember.body && getMember.body.data) && getMember.body.data.lk === lk1);
  await check('GET local-key rejects unauthenticated request', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, null, 401);
  await check('GET local-key rejects user without room access', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, outsiderToken, 404);
  await check('GET local-key rejects invalid room ID', 'GET',
    '/api/rooms-handler/rooms/not-an-object-id/local-key', null, creatorToken, 400);

  const secondRoom = await Room.create({
    name: 'Local Key Empty Room',
    type: 'bedroom',
    apartment: apartment._id,
    creator: creator._id,
    users: [creator._id]
  });
  await check('GET local-key returns 404 when no key is stored', 'GET',
    `/api/rooms-handler/rooms/${secondRoom._id}/local-key`, null, creatorToken, 404);

  // Optimistic concurrency and key rotation.
  const stale = await check('PUT local-key rejects stale expectedVersion', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: crypto.randomBytes(32).toString('hex'), expectedVersion: 0 }, creatorToken, 409);
  record('version conflict reports currentVersion and leaves key intact',
    Boolean(stale && stale.body)
      && stale.body.code === 'LOCAL_KEY_VERSION_CONFLICT'
      && stale.body.currentVersion === 1
      && (await Room.findById(roomId)).localKey === stored.localKey,
    stale && stale.body ? `currentVersion=${stale.body.currentVersion}` : 'no body');

  const lk2 = crypto.randomBytes(32).toString('hex');
  await check('PUT local-key updates with expectedVersion 1', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk2, expectedVersion: 1 }, creatorToken, 200);

  process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID = String(KEY_ID_2);
  const lk3 = crypto.randomBytes(32).toString('hex');
  await check('PUT local-key rotates encryption key ID', 'PUT',
    `/api/rooms-handler/rooms/${roomId}/local-key`,
    { device_id: deviceId, lk: lk3, expectedVersion: 2 }, creatorToken, 200);
  const rotatedStored = await Room.findById(roomId).select('localKey localKeyVersion');
  const rotatedEnvelope = Buffer.from(rotatedStored.localKey, 'base64');
  record('rotated envelope carries new encryption key ID',
    rotatedStored.localKeyVersion === 3 && rotatedEnvelope[0] === KEY_ID_2,
    `keyId=${rotatedEnvelope[0]}, version=${rotatedStored.localKeyVersion}`);
  const getRotated = await check('GET decrypts key encrypted with new key ID', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, creatorToken, 200);
  record('GET returns rotated key value',
    Boolean(getRotated && getRotated.body && getRotated.body.data)
      && getRotated.body.data.lk === lk3
      && getRotated.body.data.version === 3,
    getRotated && getRotated.body ? `version=${getRotated.body.data.version}` : 'no body');
  process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID = String(KEY_ID_1);

  // Device mismatch cleanup safety.
  await Room.updateOne({ _id: room._id }, { $set: { localKeyDeviceId: 'esp_different_board' } });
  const mismatch = await check('GET refuses key bound to a different board', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, creatorToken, 409);
  record('device mismatch uses LOCAL_KEY_DEVICE_MISMATCH',
    Boolean(mismatch && mismatch.body) && mismatch.body.code === 'LOCAL_KEY_DEVICE_MISMATCH');
  await Room.updateOne({ _id: room._id }, { $set: { localKeyDeviceId: deviceId } });

  // Re-pair cleanup.
  const beforeRepair = await Room.findById(roomId);
  beforeRepair.esp_id = `esp_${crypto.randomBytes(12).toString('hex')}`;
  await beforeRepair.save();
  const afterRepair = await Room.findById(roomId);
  record('esp_id change clears local-key fields and bumps version',
    Boolean(afterRepair)
      && afterRepair.localKey === undefined
      && afterRepair.localKeyDeviceId === undefined
      && afterRepair.localKeyUpdatedBy === undefined
      && afterRepair.localKeyVersion === 4,
    afterRepair ? `version=${afterRepair.localKeyVersion}, key=${afterRepair.localKey}` : 'missing');
  await check('GET returns 404 after re-pair cleared the key', 'GET',
    `/api/rooms-handler/rooms/${roomId}/local-key`, null, creatorToken, 404);

  // Room deletion cleanup.
  await check('PUT local-key on second room succeeds', 'PUT',
    `/api/rooms-handler/rooms/${secondRoom._id}/local-key`,
    { device_id: secondRoom.esp_id, lk: crypto.randomBytes(32).toString('hex'), expectedVersion: 0 }, creatorToken, 200);
  await check('DELETE room with stored local key succeeds', 'DELETE',
    `/api/rooms-handler/rooms/delete/${secondRoom._id}`, null, creatorToken, 200);
  record('deleting room removes the stored local key document',
    (await Room.findById(secondRoom._id)) === null);

  // One-time cleanup script removes legacy field and index.
  await Room.collection.updateOne({ _id: room._id }, { $set: { offlineId: 'legacy-offline-id' } });
  await Room.collection.createIndex({ offlineId: 1 }, { unique: true, partialFilterExpression: { offlineId: { $type: 'string' } } });
  const cleanupScript = path.join(__dirname, '..', 'src', 'scripts', 'cleanupRoomOfflineIds.js');
  execFileSync(process.execPath, [cleanupScript], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, MONGODB_URI: MONGO },
    encoding: 'utf8'
  });
  const legacyCleaned = await Room.collection.findOne({ _id: room._id });
  const indexesAfter = await Room.collection.indexes();
  record('cleanup script unsets retired offlineId and drops its index',
    Boolean(legacyCleaned) && legacyCleaned.offlineId === undefined
      && !indexesAfter.some((index) => index.key && index.key.offlineId),
    `offlineId=${legacyCleaned && legacyCleaned.offlineId}`);

  // Rate limiting on both routes (limit set to 10 for this suite).
  let putLimited = false;
  for (let i = 0; i < 30 && !putLimited; i += 1) {
    const response = await request(PORT, 'PUT', `/api/rooms-handler/rooms/${roomId}/local-key`,
      { device_id: afterRepair.esp_id, lk: 'bad', expectedVersion: 4 }, creatorToken);
    if (response.statusCode === 429) putLimited = response.body && response.body.code === 'RATE_LIMITED';
  }
  record('PUT local-key route is rate limited', putLimited);

  let getLimited = false;
  for (let i = 0; i < 30 && !getLimited; i += 1) {
    const response = await request(PORT, 'GET', `/api/rooms-handler/rooms/${roomId}/local-key`, null, creatorToken);
    if (response.statusCode === 429) getLimited = response.body && response.body.code === 'RATE_LIMITED';
  }
  record('GET local-key route is rate limited', getLimited);

  await stopServer();
  console.log(results.join('\n'));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch(async (error) => {
  console.error(error);
  try { await stopServer(); } catch { /* ignore */ }
  process.exit(1);
});
