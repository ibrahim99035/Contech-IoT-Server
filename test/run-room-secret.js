/**
 * Room secret regression test.
 *
 * Covers the server-generated room secret path:
 *   - create returns data.boardConfig.pwd exactly once
 *   - the database stores a bcrypt hash, not the plaintext
 *   - rotation invalidates the previous secret
 *   - only the creator can rotate
 *   - room list responses never expose credentials
 *   - the legacy client-supplied password path still works when the feature
 *     flag is disabled
 *
 * Usage: node test/run-room-secret.js
 */

'use strict';

const PORT = 5097;
const MONGO = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_room_secret_test';
const PASSWORD = 'TestPass123!';

process.env.MONGODB_URI = MONGO;
process.env.JWT_SECRET = 'room_secret_test_secret';
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.MQTT_ENABLED = 'false';
process.env.ROOM_SECRET_GENERATION_ENABLED = 'true';

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const { installProvisioningStub } = require('./lib/provisioningStub');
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
  installProvisioningStub();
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
    name: 'Secret Creator',
    email: 'secret-creator@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });
  const other = await User.create({
    name: 'Secret Other',
    email: 'secret-other@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });

  const login = async (email) => {
    const response = await request(PORT, 'POST', '/api/auth/login', { email, password: PASSWORD });
    return response.body && response.body.data && (response.body.data.token || response.body.data.accessToken);
  };

  const creatorToken = await login('secret-creator@test.com');
  const otherToken = await login('secret-other@test.com');

  const gold = await SubscriptionPlan.findOne({ name: 'gold' });
  await Subscription.create({
    user: creator._id,
    subscriptionPlan: gold._id,
    status: 'active',
    startDate: new Date()
  });

  const apartment = await Apartment.create({
    name: 'Secret Apartment',
    creator: creator._id,
    members: [creator._id]
  });

  const created = await check('create room returns boardConfig', 'POST', '/api/rooms-handler/rooms/create', {
    name: 'Secret Room',
    type: 'bedroom',
    apartment: apartment._id,
    roomPassword: 'weak-client-value'
  }, creatorToken, 201);

  const room = created && created.body && created.body.data && created.body.data.room;
  const boardConfig = created && created.body && created.body.data && created.body.data.boardConfig;
  const roomSecret = boardConfig && boardConfig.pwd;

  record('create response contains a 32-character boardConfig.pwd', typeof roomSecret === 'string' && roomSecret.length === 32,
    roomSecret ? `length=${roomSecret.length}` : 'missing');
  record('create response does not expose roomPassword', Boolean(room) && room.roomPassword === undefined,
    room ? `roomPassword=${room.roomPassword}` : 'no room');
  record('create response includes espId', Boolean(room) && room.espId === `esp_${room._id}`,
    room ? `espId=${room.espId}, roomId=${room._id}` : 'no room');
  record('create response returns per-board MQTT credentials once',
    Boolean(boardConfig)
      && boardConfig.mqtt_user === `board_${room._id}`
      && typeof boardConfig.mqtt_pass === 'string'
      && boardConfig.mqtt_pass.length === 32,
    boardConfig ? `mqtt_user=${boardConfig.mqtt_user}` : 'missing boardConfig');
  const stored = room ? await Room.findById(room._id) : null;
  record('stored room records MQTT provisioning ready without plaintext password',
    Boolean(stored)
      && stored.mqttProvisioningStatus === 'ready'
      && stored.mqttUsername === `board_${room._id}`
      && stored.mqtt_pass === undefined,
    stored ? `status=${stored.mqttProvisioningStatus}, username=${stored.mqttUsername}` : 'no room');
  const storedLegacyHash = stored && stored.roomPassword;
  const storedSecretHash = stored && stored.roomSecretHash;
  const matchesSecret = stored ? await stored.matchRoomPassword(roomSecret) : false;
  const matchesClientValue = stored ? await stored.matchRoomPassword('weak-client-value') : false;

  record('database stores bcrypt hashes', typeof storedLegacyHash === 'string' && storedLegacyHash.startsWith('$2')
    && typeof storedSecretHash === 'string' && storedSecretHash.startsWith('$2'),
  storedSecretHash ? `secretPrefix=${storedSecretHash.slice(0, 4)}` : 'missing');
  record('stored hash matches the generated secret', matchesSecret === true, `match=${matchesSecret}`);
  record('legacy client password remains valid during transition', matchesClientValue === true, `match=${matchesClientValue}`);

  const rotated = await check('creator can rotate the room secret', 'POST',
    `/api/rooms-handler/rooms/${room._id}/rotate-credentials`, null, creatorToken, 200);
  const newSecret = rotated && rotated.body && rotated.body.data && rotated.body.data.boardConfig && rotated.body.data.boardConfig.pwd;

  record('rotation returns a new 32-character secret', typeof newSecret === 'string' && newSecret.length === 32 && newSecret !== roomSecret,
    newSecret ? `length=${newSecret.length}` : 'missing');

  const afterRotate = room ? await Room.findById(room._id) : null;
  const oldStillMatches = afterRotate ? await afterRotate.matchRoomPassword(roomSecret) : true;
  const newMatches = afterRotate ? await afterRotate.matchRoomPassword(newSecret) : false;
  const legacyStillMatches = afterRotate ? await afterRotate.matchRoomPassword('weak-client-value') : false;
  record('old secret stops working after rotation', oldStillMatches === false, `match=${oldStillMatches}`);
  record('new secret works after rotation', newMatches === true, `match=${newMatches}`);
  record('legacy password survives server-secret rotation', legacyStillMatches === true, `match=${legacyStillMatches}`);

  const legacyUpdate = await check('legacy update-password still works', 'PUT',
    `/api/rooms-handler/rooms/${room._id}/update-password`, { newPassword: 'LegacyUpdate123!' }, creatorToken, 200);
  record('legacy update-password does not return a board secret',
    Boolean(legacyUpdate && legacyUpdate.body && legacyUpdate.body.data)
      && legacyUpdate.body.data.boardConfig === undefined,
    legacyUpdate ? `data=${JSON.stringify(legacyUpdate.body.data)}` : 'no response');

  const afterLegacyUpdate = room ? await Room.findById(room._id) : null;
  const serverSecretSurvivesLegacyUpdate = afterLegacyUpdate
    ? await afterLegacyUpdate.matchRoomPassword(newSecret)
    : false;
  const newLegacyMatches = afterLegacyUpdate
    ? await afterLegacyUpdate.matchRoomPassword('LegacyUpdate123!')
    : false;
  record('legacy update does not rotate the server secret', serverSecretSurvivesLegacyUpdate === true,
    `match=${serverSecretSurvivesLegacyUpdate}`);
  record('legacy update changes the legacy password', newLegacyMatches === true, `match=${newLegacyMatches}`);

  // Give the other user room access so the creator-only rule is exercised
  // rather than the no-access 404 path.
  await Apartment.updateOne({ _id: apartment._id }, { $addToSet: { members: other._id } });
  await Room.updateOne({ _id: room._id }, { $addToSet: { users: other._id } });
  await check('non-creator with room access cannot rotate the room secret', 'POST',
    `/api/rooms-handler/rooms/${room._id}/rotate-credentials`, null, otherToken, 403);

  const list = await check('room list returns rooms', 'GET', '/api/rooms-handler/rooms/user/get-all', null, creatorToken, 200);
  const listedRoom = list && list.body && Array.isArray(list.body.data) && list.body.data.find((item) => item.id === room._id);
  record('room list does not expose credentials',
    Boolean(listedRoom)
      && listedRoom.roomPassword === undefined
      && listedRoom.roomSecretHash === undefined
      && listedRoom.mqtt_pass === undefined
      && listedRoom.boardConfig === undefined,
    listedRoom ? `keys=${Object.keys(listedRoom).join(',')}` : 'room not listed');
  record('room list includes espConnected and espId',
    Boolean(listedRoom) && typeof listedRoom.espConnected === 'boolean' && listedRoom.espId === `esp_${room._id}`,
    listedRoom ? `espConnected=${listedRoom.espConnected}, espId=${listedRoom.espId}` : 'room not listed');

  process.env.ROOM_SECRET_GENERATION_ENABLED = 'false';
  const legacy = await check('legacy create still works with flag disabled', 'POST', '/api/rooms-handler/rooms/create', {
    name: 'Legacy Room',
    type: 'bedroom',
    apartment: apartment._id,
    roomPassword: 'LegacyPass123!'
  }, creatorToken, 201);

  const legacyData = legacy && legacy.body && legacy.body.data;
  const legacyRoom = legacyData && legacyData.room;
  const legacyStored = legacyRoom ? await Room.findById(legacyRoom._id) : null;
  const legacyMatches = legacyStored ? await legacyStored.matchRoomPassword('LegacyPass123!') : false;

  const legacyBoardConfig = legacyData && legacyData.boardConfig;
  // Per-board MQTT credentials are mandatory even when server-generated room
  // secrets are disabled, so boardConfig still carries mqtt_user/mqtt_pass;
  // what must not appear is the room-secret `pwd`.
  record('legacy response omits room secret but still provisions MQTT credentials',
    Boolean(legacyData)
      && Boolean(legacyBoardConfig)
      && legacyBoardConfig.pwd === undefined
      && legacyBoardConfig.mqtt_user === `board_${legacyRoom._id}`
      && typeof legacyBoardConfig.mqtt_pass === 'string'
      && legacyBoardConfig.mqtt_pass.length === 32,
    legacyData ? `boardConfig=${JSON.stringify(legacyBoardConfig)}` : 'no data');
  record('legacy client password still works when disabled', legacyMatches === true, `match=${legacyMatches}`);
  record('legacy room has no server secret hash',
    Boolean(legacyStored) && legacyStored.roomSecretHash === undefined,
    legacyStored ? `roomSecretHash=${legacyStored.roomSecretHash}` : 'no room');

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
