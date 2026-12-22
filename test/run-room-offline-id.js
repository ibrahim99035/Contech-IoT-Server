/**
 * Offline room identifier regression test.
 *
 * Covers:
 *   - create returns the same offlineId in room and boardConfig.offline_id
 *   - client-supplied offlineId is rejected
 *   - room lists, dedicated endpoint, and socket-facing room data expose it
 *   - only users with room access can read it
 *   - identifiers are unique per room and immutable across rotation/password updates
 *   - the dedicated endpoint self-heals a missing value
 *   - the backfill script fills only missing values and is idempotent
 *
 * Usage: node test/run-room-offline-id.js
 */

'use strict';

const path = require('path');
const { execFileSync } = require('child_process');
const PORT = 5101;
const MONGO = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_room_offline_id_test';
const PASSWORD = 'TestPass123!';

process.env.MONGODB_URI = MONGO;
process.env.JWT_SECRET = 'room_offline_id_test_secret';
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.MQTT_ENABLED = 'false';
process.env.ROOM_SECRET_GENERATION_ENABLED = 'true';

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const { SubscriptionPlan, Subscription } = require('../src/models/subscriptionSystemModels');
const seedSubscriptionLimits = require('../src/scripts/seedSubscriptionLimits');

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

async function check(name, method, path, body, token, expect) {
  let response;
  try {
    response = await request(PORT, method, path, body, token);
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
  await seedSubscriptionLimits();

  await Promise.all([
    User.deleteMany({}),
    Apartment.deleteMany({}),
    Room.deleteMany({}),
    SubscriptionPlan.deleteMany({}),
    Subscription.deleteMany({})
  ]);
  await seedSubscriptionLimits();

  const creator = await User.create({
    name: 'Offline Creator',
    email: 'offline-creator@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });
  const member = await User.create({
    name: 'Offline Member',
    email: 'offline-member@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });
  await User.create({
    name: 'Offline Outsider',
    email: 'offline-outsider@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });

  const login = async (email) => {
    const response = await request(PORT, 'POST', '/api/auth/login', { email, password: PASSWORD });
    return response.body && response.body.data && (response.body.data.token || response.body.data.accessToken);
  };

  const creatorToken = await login('offline-creator@test.com');
  const memberToken = await login('offline-member@test.com');
  const outsiderToken = await login('offline-outsider@test.com');

  const gold = await SubscriptionPlan.findOne({ name: 'gold' });
  await Subscription.create({
    user: creator._id,
    subscriptionPlan: gold._id,
    status: 'active',
    startDate: new Date()
  });

  const apartment = await Apartment.create({
    name: 'Offline Apartment',
    creator: creator._id,
    members: [creator._id]
  });

  const rejected = await check('client-supplied offlineId is rejected', 'POST',
    '/api/rooms-handler/rooms/create', {
      name: 'Rejected Room',
      type: 'bedroom',
      apartment: apartment._id,
      offlineId: 'client-supplied-value'
    }, creatorToken, 400);
  record('rejected create does not create a room',
    Boolean(rejected) && await Room.countDocuments({ name: 'Rejected Room' }) === 0);

  const created = await check('create room returns offline identifier', 'POST',
    '/api/rooms-handler/rooms/create', {
      name: 'Offline Room',
      type: 'bedroom',
      apartment: apartment._id
    }, creatorToken, 201);

  const room = created && created.body && created.body.data && created.body.data.room;
  const boardConfig = created && created.body && created.body.data && created.body.data.boardConfig;
  const offlineId = room && room.offlineId;

  record('room.offlineId is a 32-character base64url string',
    typeof offlineId === 'string' && offlineId.length === 32 && /^[A-Za-z0-9_-]+$/.test(offlineId),
    offlineId ? `length=${offlineId.length}` : 'missing');
  record('boardConfig.offline_id matches room.offlineId',
    Boolean(boardConfig) && boardConfig.offline_id === offlineId,
    boardConfig ? `offline_id=${boardConfig.offline_id}` : 'no boardConfig');

  const stored = room ? await Room.findById(room._id) : null;
  record('database stores the same offlineId',
    Boolean(stored) && stored.offlineId === offlineId,
    stored ? `offlineId=${stored.offlineId}` : 'no room');

  // Give the member access to the apartment and the room.
  await Apartment.updateOne({ _id: apartment._id }, { $addToSet: { members: member._id } });
  await Room.updateOne({ _id: room._id }, { $addToSet: { users: member._id } });

  const byUser = await check('user room list returns offlineId', 'GET',
    '/api/rooms-handler/rooms/user/get-all', null, creatorToken, 200);
  const listedByUser = byUser && byUser.body && Array.isArray(byUser.body.data)
    && byUser.body.data.find((item) => item.id === room._id);
  record('user room list offlineId matches',
    Boolean(listedByUser) && listedByUser.offlineId === offlineId,
    listedByUser ? `offlineId=${listedByUser.offlineId}` : 'room not listed');

  const byApartment = await check('apartment room list returns offlineId', 'GET',
    `/api/rooms-handler/rooms/apartment/${apartment._id}`, null, creatorToken, 200);
  const listedByApartment = byApartment && byApartment.body && byApartment.body.data
    && byApartment.body.data.rooms && byApartment.body.data.rooms.find((item) => item.id === room._id);
  record('apartment room list offlineId matches',
    Boolean(listedByApartment) && listedByApartment.offlineId === offlineId,
    listedByApartment ? `offlineId=${listedByApartment.offlineId}` : 'room not listed');

  const byId = await check('creator retrieves offlineId by room id', 'GET',
    `/api/rooms-handler/rooms/${room._id}/offline-id`, null, creatorToken, 200);
  record('by-id endpoint returns the same offlineId',
    Boolean(byId && byId.body && byId.body.data) && byId.body.data.offlineId === offlineId,
    byId && byId.body ? `offlineId=${byId.body.data && byId.body.data.offlineId}` : 'no response');

  const memberById = await check('room member retrieves offlineId by room id', 'GET',
    `/api/rooms-handler/rooms/${room._id}/offline-id`, null, memberToken, 200);
  record('member receives the same offlineId',
    Boolean(memberById && memberById.body && memberById.body.data) && memberById.body.data.offlineId === offlineId,
    memberById && memberById.body ? `offlineId=${memberById.body.data && memberById.body.data.offlineId}` : 'no response');

  await check('unauthenticated request is rejected', 'GET',
    `/api/rooms-handler/rooms/${room._id}/offline-id`, null, null, 401);
  await check('user without room access is rejected', 'GET',
    `/api/rooms-handler/rooms/${room._id}/offline-id`, null, outsiderToken, 404);
  await check('invalid room id is rejected', 'GET',
    '/api/rooms-handler/rooms/not-an-object-id/offline-id', null, creatorToken, 400);

  const second = await check('second room create succeeds', 'POST',
    '/api/rooms-handler/rooms/create', {
      name: 'Offline Room Two',
      type: 'bedroom',
      apartment: apartment._id
    }, creatorToken, 201);
  const secondRoom = second && second.body && second.body.data && second.body.data.room;
  record('offline identifiers are unique across rooms',
    Boolean(secondRoom) && typeof secondRoom.offlineId === 'string'
      && secondRoom.offlineId.length === 32 && secondRoom.offlineId !== offlineId,
    secondRoom ? `first=${offlineId}, second=${secondRoom.offlineId}` : 'no second room');

  const rotated = await check('rotate credentials succeeds', 'POST',
    `/api/rooms-handler/rooms/${room._id}/rotate-credentials`, { scope: 'room' }, creatorToken, 200);
  const rotatedConfig = rotated && rotated.body && rotated.body.data && rotated.body.data.boardConfig;
  record('rotation returns the unchanged offline_id',
    Boolean(rotatedConfig) && rotatedConfig.offline_id === offlineId,
    rotatedConfig ? `offline_id=${rotatedConfig.offline_id}` : 'no boardConfig');

  await check('legacy update-password succeeds', 'PUT',
    `/api/rooms-handler/rooms/${room._id}/update-password`, { newPassword: 'LegacyUpdate123!' }, creatorToken, 200);

  const afterUpdates = await Room.findById(room._id);
  record('offlineId is unchanged after rotation and password update',
    Boolean(afterUpdates) && afterUpdates.offlineId === offlineId,
    afterUpdates ? `offlineId=${afterUpdates.offlineId}` : 'no room');

  // Self-heal path on the dedicated endpoint.
  await Room.updateOne({ _id: room._id }, { $unset: { offlineId: 1 } });
  const healed = await check('by-id endpoint self-heals a missing offlineId', 'GET',
    `/api/rooms-handler/rooms/${room._id}/offline-id`, null, creatorToken, 200);
  const healedId = healed && healed.body && healed.body.data && healed.body.data.offlineId;
  const healedStored = await Room.findById(room._id);
  record('self-healed offlineId is valid and persisted',
    typeof healedId === 'string' && healedId.length === 32 && healedId !== offlineId
      && Boolean(healedStored) && healedStored.offlineId === healedId,
    `healed=${healedId}, stored=${healedStored && healedStored.offlineId}`);

  const healedAgain = await check('second by-id read is stable', 'GET',
    `/api/rooms-handler/rooms/${room._id}/offline-id`, null, creatorToken, 200);
  record('second by-id read returns the healed offlineId',
    Boolean(healedAgain && healedAgain.body && healedAgain.body.data) && healedAgain.body.data.offlineId === healedId,
    healedAgain && healedAgain.body ? `offlineId=${healedAgain.body.data && healedAgain.body.data.offlineId}` : 'no response');

  // Backfill path on the second room.
  await Room.updateOne({ _id: secondRoom._id }, { $unset: { offlineId: 1 } });
  const script = path.join(__dirname, '..', 'src', 'scripts', 'backfillRoomOfflineIds.js');
  const runBackfill = () => execFileSync(process.execPath, [script], {
    cwd: path.join(__dirname, '..'),
    env: { ...process.env, MONGODB_URI: MONGO },
    encoding: 'utf8'
  });

  runBackfill();
  const afterBackfill = await Room.findById(secondRoom._id);
  const backfilledId = afterBackfill && afterBackfill.offlineId;
  record('backfill assigns a missing offlineId',
    typeof backfilledId === 'string' && backfilledId.length === 32
      && backfilledId !== offlineId && backfilledId !== healedId,
    `backfilled=${backfilledId}`);

  const untouched = await Room.findById(room._id);
  record('backfill does not overwrite existing offlineId',
    Boolean(untouched) && untouched.offlineId === healedId,
    `existing=${untouched && untouched.offlineId}`);

  runBackfill();
  const afterSecondBackfill = await Room.findById(secondRoom._id);
  record('backfill is idempotent',
    Boolean(afterSecondBackfill) && afterSecondBackfill.offlineId === backfilledId,
    `after=${afterSecondBackfill && afterSecondBackfill.offlineId}`);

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
