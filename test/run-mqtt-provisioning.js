/**
 * Real-broker MQTT provisioning, ACL, shared-account guard and TLS policy suite.
 *
 * Starts an ephemeral Mosquitto broker (native `mosquitto` when installed, or
 * Docker fallback) with dynamic security and the M5 cipher policy. It FAILS
 * when neither a native broker/plugin nor Docker is available; it never prints
 * SKIP and exits 0.
 *
 * Covers:
 *   - per-board provisioning, explicit ACL boundaries, OTA topic isolation
 *   - rotation invalidation and deterministic deprovision
 *   - API least-privilege identity (contech-api / api-server) boundaries
 *   - shared-account guard refusal (403), persisted counter and dashboard read
 *   - fail-closed room creation (503, failed room, no credentials, no residue)
 *   - broker TLS 1.2 AEAD/ECDHE-only cipher policy
 *
 * Usage: node test/run-mqtt-provisioning.js
 */

'use strict';

const fs = require('fs');
const { spawnSync } = require('child_process');

const { startBroker, connectClient, expectConnectRefused } = require('./lib/broker');

const HTTP_PORT = 5102;
const ADMIN_USER = 'dynadmin';
const ADMIN_PASSWORD = 'DynAdminPass123!';
const SHARED_USER = 'shareduser';
const SHARED_PASSWORD = 'SharedPass123!';
const API_USER = 'contech-api';
const API_PASSWORD = 'ApiServerPass123!';
const ROOM_ONE = '64b000000000000000000001';
const ROOM_TWO = '64b000000000000000000002';
const ORIGINAL_ADMIN_PASSWORD = ADMIN_PASSWORD;

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function subscribe(client, topic) {
  return new Promise((resolve, reject) => {
    client.subscribe(topic, { qos: 1 }, (error, granted) => {
      if (error) return reject(error);
      const qos = granted && granted[0] ? granted[0].qos : 128;
      if (qos === 128) return reject(new Error(`Subscription denied: ${topic}`));
      resolve();
    });
  });
}

function publish(client, topic, message) {
  return new Promise((resolve, reject) => {
    client.publish(topic, message, { qos: 1 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function nextMessage(client, topic, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('message', handler);
      reject(new Error(`Timed out waiting for ${topic}`));
    }, timeoutMs);

    function handler(receivedTopic, payload) {
      if (receivedTopic !== topic) return;
      clearTimeout(timer);
      client.off('message', handler);
      resolve(payload.toString());
    }

    client.on('message', handler);
  });
}

async function expectNoMessage(client, topic, trigger, waitMs = 500) {
  let received = false;
  const handler = (receivedTopic) => {
    if (receivedTopic === topic) received = true;
  };
  client.on('message', handler);
  await trigger();
  await sleep(waitMs);
  client.off('message', handler);
  return received === false;
}

function byId(id) {
  return `home-automation/esp/${id}`;
}

function summary() {
  console.log(results.join('\n'));
  console.log(`\n${passed} passed, ${failed} failed`);
}

async function main() {
  const broker = await startBroker({ adminUsername: ADMIN_USER, adminPassword: ADMIN_PASSWORD });
  const clients = [];
  let server = null;
  let stopServer = null;

  const track = (client) => {
    clients.push(client);
    return client;
  };

  try {
    // ── Environment for the real provisioning service ─────────────────────
    process.env.MQTT_DYN_SEC_ADMIN_BROKER_URL = broker.tlsUrl;
    process.env.MQTT_DYN_SEC_ADMIN_CA_FILE = broker.caFile;
    process.env.MQTT_DYN_SEC_ADMIN_USERNAME = ADMIN_USER;
    process.env.MQTT_DYN_SEC_ADMIN_PASSWORD = ADMIN_PASSWORD;
    process.env.MQTT_BROKER_URL = broker.plainUrl;
    process.env.MQTT_ENABLED = 'true';
    process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED = 'true';
    process.env.MQTT_DYN_SEC_ENABLED = 'true';
    process.env.MQTT_PROVISIONING_TIMEOUT_MS = '4000';
    process.env.MQTT_USERNAME = SHARED_USER;
    process.env.MQTT_PASSWORD = SHARED_PASSWORD;
    process.env.MQTT_SHARED_USERNAME = SHARED_USER;
    delete process.env.MQTT_API_USERNAME;
    delete process.env.MQTT_API_PASSWORD;
    process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_mqtt_provisioning_test';
    process.env.JWT_SECRET = process.env.JWT_SECRET || 'mqtt_provisioning_test_secret';
    process.env.NODE_ENV = 'test';
    process.env.SCHEDULER_ENABLED = 'false';
    process.env.ESP_RECONCILE_ENABLED = 'false';

    const provisioning = require('../src/services/mqttProvisioning');

    // ── Shared account bootstrap ───────────────────────────────────────────
    await provisioning.ensureSharedAccount();
    record('shared dynsec account bootstrapped', true);

    const shared = track(await connectClient(broker.tlsUrl, {
      caFile: broker.caFile,
      username: SHARED_USER,
      password: SHARED_PASSWORD,
      clientId: `shared-${process.pid}`
    }));

    await subscribe(shared, 'home-automation/test/shared');
    const sharedMessage = nextMessage(shared, 'home-automation/test/shared');
    await publish(shared, 'home-automation/test/shared', 'shared-ok');
    record('shared account can publish and receive (transition path)', (await sharedMessage) === 'shared-ok');

    // ── Provision two boards ───────────────────────────────────────────────
    const boardOne = {
      roomId: ROOM_ONE,
      espId: `esp_${ROOM_ONE}`,
      username: provisioning.mqttUsernameForRoom(ROOM_ONE),
      password: provisioning.generateMqttPassword()
    };
    const boardTwo = {
      roomId: ROOM_TWO,
      espId: `esp_${ROOM_TWO}`,
      username: provisioning.mqttUsernameForRoom(ROOM_TWO),
      password: provisioning.generateMqttPassword()
    };

    record('generated MQTT password is 32 characters', boardOne.password.length === 32,
      `length=${boardOne.password.length}`);

    await provisioning.provisionBoard(boardOne);
    await provisioning.provisionBoard(boardTwo);
    record('two board clients provisioned and read-back verified', true);

    const clientOne = track(await connectClient(broker.tlsUrl, {
      caFile: broker.caFile,
      username: boardOne.username,
      password: boardOne.password,
      clientId: `board-one-${process.pid}`
    }));
    track(await connectClient(broker.tlsUrl, {
      caFile: broker.caFile,
      username: boardTwo.username,
      password: boardTwo.password,
      clientId: `board-two-${process.pid}`
    }));

    const ownTopic = `${byId(boardOne.espId)}/auth/response`;
    await subscribe(clientOne, ownTopic);
    await subscribe(shared, ownTopic);
    const ownMessage = nextMessage(clientOne, ownTopic);
    await publish(shared, ownTopic, 'own-ok');
    record('board can receive on its own esp topic', (await ownMessage) === 'own-ok');

    const ownPublishTopic = `${byId(boardOne.espId)}/auth`;
    await subscribe(shared, ownPublishTopic);
    const ownPublish = nextMessage(shared, ownPublishTopic);
    await publish(clientOne, ownPublishTopic, 'board-publish-ok');
    record('board can publish on its own esp topic', (await ownPublish) === 'board-publish-ok');

    const roomTopic = `home-automation/esp/room/${boardOne.roomId}/cmd`;
    await subscribe(clientOne, roomTopic);
    await subscribe(shared, roomTopic);
    const roomMessage = nextMessage(clientOne, roomTopic);
    await publish(shared, roomTopic, 'room-ok');
    record('board can receive room command topics', (await roomMessage) === 'room-ok');

    const boardRoomPublishDenied = await expectNoMessage(
      shared,
      roomTopic,
      () => publish(clientOne, roomTopic, 'board-must-not-command')
    );
    record('board cannot publish on the room command tree', boardRoomPublishDenied);

    const otherPublishTopic = `${byId(boardTwo.espId)}/auth`;
    await subscribe(shared, otherPublishTopic);
    const otherPublishDenied = await expectNoMessage(
      shared,
      otherPublishTopic,
      () => publish(clientOne, otherPublishTopic, 'should-not-arrive')
    );
    record('board cannot publish on another board topic', otherPublishDenied);

    const otherRoomTopic = `home-automation/esp/room/${boardTwo.roomId}/cmd`;
    try {
      await subscribe(clientOne, otherRoomTopic);
    } catch {
      // A denied SUBACK is also acceptable; the message check covers filtering.
    }
    const otherRoomDenied = await expectNoMessage(
      clientOne,
      otherRoomTopic,
      () => publish(shared, otherRoomTopic, 'should-not-arrive')
    );
    record('board cannot receive another room command topic', otherRoomDenied);

    // ── OTA topic boundaries ───────────────────────────────────────────────
    const ownOtaReq = `${byId(boardOne.espId)}/ota/req`;
    const ownDiag = `${byId(boardOne.espId)}/diag`;
    const ownCheck = `${byId(boardOne.espId)}/ota/check`;
    const ownManifest = `${byId(boardOne.espId)}/ota/res/manifest`;
    const ownChunk = `${byId(boardOne.espId)}/ota/res/chunk`;
    await subscribe(shared, ownOtaReq);
    await subscribe(shared, ownDiag);
    const otaReqMessage = nextMessage(shared, ownOtaReq);
    await publish(clientOne, ownOtaReq, 'ota-request');
    const diagMessage = nextMessage(shared, ownDiag);
    await publish(clientOne, ownDiag, '{"fw":"2.0.2","slot":"A"}');
    record('board can publish its own OTA request and diag topics',
      (await otaReqMessage) === 'ota-request' && (await diagMessage).includes('2.0.2'));

    await subscribe(clientOne, ownCheck);
    await subscribe(clientOne, ownManifest);
    await subscribe(clientOne, ownChunk);
    const checkMessage = nextMessage(clientOne, ownCheck);
    await publish(shared, ownCheck, '1');
    const manifestMessage = nextMessage(clientOne, ownManifest);
    await publish(shared, ownManifest, Buffer.alloc(120, 1));
    const chunkMessage = nextMessage(clientOne, ownChunk);
    await publish(shared, ownChunk, Buffer.from([0, 0, 0, 0, 9, 8, 7, 6]));
    record('board can subscribe to its own OTA check, manifest and chunk topics',
      (await checkMessage) === '1'
        && (await manifestMessage).length > 0
        && (await chunkMessage).length > 0);

    const otherOtaReq = `${byId(boardTwo.espId)}/ota/req`;
    const otherCheck = `${byId(boardTwo.espId)}/ota/check`;
    await subscribe(shared, otherOtaReq);
    await subscribe(shared, otherCheck);
    const crossBoardOtaPublishDenied = await expectNoMessage(
      shared,
      otherOtaReq,
      () => publish(clientOne, otherOtaReq, 'cross-board')
    );
    record('board cannot publish another board OTA request topic', crossBoardOtaPublishDenied);

    const ownCheckPublishDenied = await expectNoMessage(
      shared,
      ownCheck,
      () => publish(clientOne, ownCheck, 'forged-check')
    );
    record('board cannot publish server-to-board OTA check topic', ownCheckPublishDenied);

    let ownOtaSubscribeDenied = false;
    try {
      await subscribe(clientOne, ownOtaReq);
    } catch {
      ownOtaSubscribeDenied = true;
    }
    if (!ownOtaSubscribeDenied) {
      ownOtaSubscribeDenied = await expectNoMessage(
        clientOne,
        ownOtaReq,
        () => publish(shared, ownOtaReq, 'server-should-not-send')
      );
    }
    record('board cannot subscribe to OTA request/diag topics', ownOtaSubscribeDenied);

    let otherOtaSubscribeDenied = false;
    try {
      await subscribe(clientOne, otherCheck);
    } catch {
      otherOtaSubscribeDenied = true;
    }
    if (!otherOtaSubscribeDenied) {
      otherOtaSubscribeDenied = await expectNoMessage(
        clientOne,
        otherCheck,
        () => publish(shared, otherCheck, 'cross-board-check')
      );
    }
    record('board cannot subscribe to another board OTA topics', otherOtaSubscribeDenied);

    // Flags off must refuse, never degrade to the shared account.
    process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED = 'false';
    let flagsOffError = null;
    try {
      await provisioning.provisionBoard({
        roomId: '64b000000000000000000099',
        espId: 'esp_64b000000000000000000099',
        password: provisioning.generateMqttPassword()
      });
    } catch (error) {
      flagsOffError = error;
    }
    process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED = 'true';
    record('flags off refuses instead of returning shared credentials',
      flagsOffError instanceof provisioning.ProvisioningRefused
        && flagsOffError.code === 'PROVISIONING_REFUSED'
        && !('password' in flagsOffError),
      flagsOffError ? flagsOffError.code : 'no error');

    // ── API least-privilege identity (M3) ──────────────────────────────────
    const apiIdentity = await provisioning.ensureApiIdentity({ username: API_USER, password: API_PASSWORD });
    record('API identity provisioned and verified', apiIdentity.username === API_USER
      && apiIdentity.roleName === provisioning.API_ROLE);

    const apiAcls = provisioning.apiServerAcls();
    const apiPublishTopics = apiAcls
      .filter((acl) => acl.acltype === 'publishClientSend')
      .map((acl) => acl.topic);
    record('api-server publish ACLs are scoped (no home-automation/#)', apiAcls.length > 0
      && !apiPublishTopics.includes('home-automation/#')
      && apiPublishTopics.includes('home-automation/esp/room/+/#')
      && apiPublishTopics.includes('home-automation/esp/+/ota/check'));
    record('api-server subscribe ACLs cover presence and ESP inbound topics',
      apiAcls.some((acl) => acl.acltype === 'subscribePattern' && acl.topic === 'contech/presence/esp/+')
      && apiAcls.some((acl) => acl.acltype === 'subscribePattern' && acl.topic === 'home-automation/esp/+/diag'));

    const apiClient = track(await connectClient(broker.tlsUrl, {
      caFile: broker.caFile,
      username: API_USER,
      password: API_PASSWORD,
      clientId: `api-${process.pid}`
    }));
    const apiCommandTopic = `home-automation/esp/room/${boardOne.roomId}/cmd`;
    await subscribe(shared, apiCommandTopic);
    const apiCommandMsg = nextMessage(shared, apiCommandTopic);
    await publish(apiClient, apiCommandTopic, '{"action":"on"}');
    record('API identity can publish room commands', (await apiCommandMsg) === '{"action":"on"}');

    const apiBoardPublishTopic = `${byId(boardOne.espId)}/auth`;
    await subscribe(shared, apiBoardPublishTopic);
    const apiBoardPublishDenied = await expectNoMessage(
      shared,
      apiBoardPublishTopic,
      () => publish(apiClient, apiBoardPublishTopic, 'api-must-not-publish-board-topic')
    );
    record('API identity cannot publish on a board tree', apiBoardPublishDenied);

    let apiForeignSubscribeDenied = false;
    try {
      await subscribe(apiClient, apiCommandTopic);
    } catch {
      apiForeignSubscribeDenied = true;
    }
    if (!apiForeignSubscribeDenied) {
      apiForeignSubscribeDenied = await expectNoMessage(
        apiClient,
        apiCommandTopic,
        () => publish(shared, apiCommandTopic, 'api-must-not-receive-command')
      );
    }
    record('API identity cannot subscribe to room command topics', apiForeignSubscribeDenied);

    const apiReceiveClient = track(await connectClient(broker.tlsUrl, {
      caFile: broker.caFile,
      username: API_USER,
      password: API_PASSWORD,
      clientId: `api-recv-${process.pid}`
    }));
    await subscribe(apiReceiveClient, 'home-automation/esp/+/status');
    const statusTopic = `${byId(boardOne.espId)}/status`;
    const statusMsg = nextMessage(apiReceiveClient, statusTopic);
    await publish(clientOne, statusTopic, 'online');
    record('API identity can receive board status', (await statusMsg) === 'online');

    // ── Rotation and deprovision ───────────────────────────────────────────
    const rotatedPassword = provisioning.generateMqttPassword();
    await provisioning.ensureBoardPassword({ ...boardOne, password: rotatedPassword });
    record('old board password stops working after rotation',
      Boolean(await expectConnectRefused(broker.tlsUrl, {
        caFile: broker.caFile,
        username: boardOne.username,
        password: boardOne.password,
        clientId: `old-board-${process.pid}`
      })));

    const rotatedClient = track(await connectClient(broker.tlsUrl, {
      caFile: broker.caFile,
      username: boardOne.username,
      password: rotatedPassword,
      clientId: `new-board-${process.pid}`
    }));
    record('new board password works after rotation', Boolean(rotatedClient));

    await provisioning.deprovisionBoard({ roomId: boardTwo.roomId, username: boardTwo.username });
    record('deprovisioned board cannot connect',
      Boolean(await expectConnectRefused(broker.tlsUrl, {
        caFile: broker.caFile,
        username: boardTwo.username,
        password: boardTwo.password,
        clientId: `gone-board-${process.pid}`
      })));
    const boardTwoVerify = await provisioning.verifyBoardProvisioning({
      roomId: boardTwo.roomId,
      espId: boardTwo.espId
    });
    record('deprovisioned board has no residual broker policy', boardTwoVerify.valid === false);

    // ── HTTP integration: guard, refusal, admin dashboard ──────────────────
    const { startServer } = require('./lib/bootstrap');
    stopServer = require('./lib/bootstrap').stopServer;
    const { request } = require('./lib/httpClient');
    const jwt = require('jsonwebtoken');
    const User = require('../src/models/User');
    const Apartment = require('../src/models/Apartment');
    const Room = require('../src/models/Room');
    const MqttGuardState = require('../src/models/MqttGuardState');
    const { SubscriptionPlan, Subscription } = require('../src/models/subscriptionSystemModels');
    const seedSubscriptionLimits = require('../src/scripts/seedSubscriptionLimits');
    const { getSharedAccountGuardState } = require('../src/services/sharedAccountGuard');
    const { dashboardHandler } = require('../src/admin/dashboardHandler');

    server = await startServer({ httpPort: HTTP_PORT, mongoUri: process.env.MONGODB_URI });
    await seedSubscriptionLimits();
    await Promise.all([
      User.deleteMany({}), Apartment.deleteMany({}), Room.deleteMany({}), Subscription.deleteMany({}),
      MqttGuardState.deleteMany({})
    ]);

    const user = await User.create({
      name: 'Board Owner',
      email: 'board-owner@mqtt-test.local',
      password: 'TestPass123!',
      role: 'customer',
      active: true,
      emailActivated: true
    });
    const plan = await SubscriptionPlan.findOne({ name: 'gold' });
    await Subscription.create({ user: user._id, subscriptionPlan: plan._id, status: 'active', startDate: new Date() });
    const apartment = await Apartment.create({ name: 'Board Apt', creator: user._id, members: [user._id] });
    const token = jwt.sign({ id: user._id.toString(), role: 'customer' }, process.env.JWT_SECRET, { expiresIn: '1h' });

    const created = await request(HTTP_PORT, 'POST', '/api/rooms-handler/rooms/create', {
      name: 'Provisioned HTTP Room',
      type: 'living_room',
      apartment: apartment._id.toString(),
      roomPassword: 'Pass1234!'
    }, token);
    const createdData = created.body && created.body.data;
    const createdRoomDoc = createdData && createdData.room;
    const createdBoardConfig = createdData && createdData.boardConfig;
    record('room create succeeds with mandatory per-board MQTT credentials', created.statusCode === 201
      && Boolean(createdRoomDoc) && createdRoomDoc.mqttProvisioningStatus === 'ready'
      && createdBoardConfig && createdBoardConfig.mqtt_user === `board_${createdRoomDoc._id}`
      && typeof createdBoardConfig.mqtt_pass === 'string' && createdBoardConfig.mqtt_pass.length === 32,
    `status=${created.statusCode} room=${createdRoomDoc && createdRoomDoc._id}`);

    if (createdRoomDoc) {
      const verifyHttpBoard = await provisioning.verifyBoardProvisioning({
        roomId: createdRoomDoc._id,
        espId: createdRoomDoc.esp_id
      });
      record('HTTP-created room has a verified broker client/role', verifyHttpBoard.valid === true);
    }

    const guardBefore = await getSharedAccountGuardState();
    const refused = await request(HTTP_PORT, 'POST', `/api/rooms/${createdRoomDoc && createdRoomDoc._id}/command`, {
      action: 'on'
    }, token);
    const guardAfter = await getSharedAccountGuardState();
    record('shared-account command on provisioned room refused 403 shared_account_refused',
      refused.statusCode === 403
        && refused.body && refused.body.error === 'shared_account_refused'
        && refused.body.code === 'SHARED_ACCOUNT_REFUSED',
      `status=${refused.statusCode} body=${JSON.stringify(refused.body).slice(0, 160)}`);
    record('shared-account guard refusal is persisted with counter and timestamp',
      guardAfter.sharedAccountRefusedTotal === guardBefore.sharedAccountRefusedTotal + 1
        && Boolean(guardAfter.lastSharedUseAt)
        && guardAfter.lastRefusedRoomId === String(createdRoomDoc && createdRoomDoc._id),
      `before=${guardBefore.sharedAccountRefusedTotal} after=${guardAfter.sharedAccountRefusedTotal}`);

    const unprovisionedRoom = await Room.create({
      name: 'Unprovisioned Room',
      type: 'other',
      apartment: apartment._id,
      creator: user._id,
      users: [user._id]
    });
    const allowedCommand = await request(HTTP_PORT, 'POST', `/api/rooms/${unprovisionedRoom._id}/command`, {
      action: 'on'
    }, token);
    record('shared-account command on room without per-board credentials is allowed',
      allowedCommand.statusCode === 202,
      `status=${allowedCommand.statusCode} body=${JSON.stringify(allowedCommand.body).slice(0, 120)}`);

    // Fail closed: break only the dynsec admin credential for one room create.
    process.env.MQTT_DYN_SEC_ADMIN_PASSWORD = 'wrong-admin-password';
    const refusedCreate = await request(HTTP_PORT, 'POST', '/api/rooms-handler/rooms/create', {
      name: 'Failed Provision Room',
      type: 'bedroom',
      apartment: apartment._id.toString(),
      roomPassword: 'Pass1234!'
    }, token);
    process.env.MQTT_DYN_SEC_ADMIN_PASSWORD = ORIGINAL_ADMIN_PASSWORD;

    record('provisioning failure returns 503 with no credentials', refusedCreate.statusCode === 503
      && !JSON.stringify(refusedCreate.body || {}).includes('mqtt_user')
      && !JSON.stringify(refusedCreate.body || {}).includes('mqtt_pass')
      && refusedCreate.body && refusedCreate.body.code === 'PROVISIONING_REFUSED',
    `status=${refusedCreate.statusCode} body=${JSON.stringify(refusedCreate.body).slice(0, 160)}`);

    const failedRoom = await Room.findOne({ name: 'Failed Provision Room' });
    record('failed provisioning marks room failed and stores no credential secret',
      Boolean(failedRoom)
        && failedRoom.mqttProvisioningStatus === 'failed'
        && Boolean(failedRoom.mqttProvisioningError)
        && failedRoom.mqttUsername === `board_${failedRoom._id}`
        && failedRoom.mqttAclFingerprint === undefined,
      failedRoom ? `status=${failedRoom.mqttProvisioningStatus}` : 'room missing');

    if (failedRoom) {
      const failedResidue = await provisioning.verifyBoardProvisioning({
        roomId: failedRoom._id.toString(),
        espId: failedRoom.esp_id
      });
      record('failed provisioning leaves no broker client or role residue', failedResidue.valid === false);

      const failedCommand = await request(HTTP_PORT, 'POST', `/api/rooms/${failedRoom._id}/command`, {
        action: 'on'
      }, token);
      record('failed room stays out of the shared-account command path',
        failedCommand.statusCode === 403 && failedCommand.body
          && failedCommand.body.error === 'shared_account_refused',
        `status=${failedCommand.statusCode}`);

      // Even after the API switches to its own broker identity, a failed
      // provision stays out of the command path with 503 PROVISIONING_REFUSED.
      const mqttContext = require('../src/mqtt/context');
      const previousUsername = mqttContext.context.client && mqttContext.context.client.options
        ? mqttContext.context.client.options.username
        : undefined;
      if (mqttContext.context.client && mqttContext.context.client.options) {
        mqttContext.context.client.options.username = API_USER;
      }
      const failedCommandOwnIdentity = await request(HTTP_PORT, 'POST', `/api/rooms/${failedRoom._id}/command`, {
        action: 'on'
      }, token);
      if (mqttContext.context.client && mqttContext.context.client.options) {
        if (previousUsername === undefined) delete mqttContext.context.client.options.username;
        else mqttContext.context.client.options.username = previousUsername;
      }
      record('failed room is refused with 503 on the API broker identity too',
        failedCommandOwnIdentity.statusCode === 503
          && failedCommandOwnIdentity.body
          && failedCommandOwnIdentity.body.code === 'PROVISIONING_REFUSED',
        `status=${failedCommandOwnIdentity.statusCode} body=${JSON.stringify(failedCommandOwnIdentity.body).slice(0, 120)}`);
    }

    const guardState = await getSharedAccountGuardState();
    const dashboard = await dashboardHandler();
    record('admin dashboard surfaces failed provisioning rooms',
      dashboard.failedProvisioningRooms.some((room) => failedRoom && room._id === String(failedRoom._id))
        && dashboard.stats.failedProvisioningRooms >= 1,
      `listed=${dashboard.failedProvisioningRooms.length}`);
    record('admin dashboard exposes persisted shared-account refusal counter',
      dashboard.sharedAccountGuard.sharedAccountRefusedTotal === guardState.sharedAccountRefusedTotal
        && dashboard.stats.sharedAccountRefusedTotal === guardState.sharedAccountRefusedTotal
        && Boolean(dashboard.sharedAccountGuard.lastSharedUseAt),
      `counter=${dashboard.sharedAccountGuard.sharedAccountRefusedTotal}`);

    // ── M3 retirement preconditions ────────────────────────────────────────
    const retirement = require('../src/retirement');
    const now = Date.now();
    const apiClientDoc = { username: API_USER, disabled: false, roles: [{ rolename: 'api-server' }] };
    const apiRole = {
      rolename: 'api-server',
      acls: retirement.REQUIRED_ACLS.map((acl) => ({ ...acl, allow: true }))
    };
    const goodVerification = {
      client: API_USER,
      brokerUrl: broker.tlsUrl,
      verifiedAt: new Date(now - 60000).toISOString(),
      checks: {
        publishCommand: true,
        receiveStatus: true,
        boardTreeDenied: true,
        foreignRoomDenied: true
      }
    };
    const goodConnections = {
      clients: [{ clientId: 'api-1', username: API_USER, connected: true }]
    };
    const goodApproval = {
      approvedBy: 'ops-lead',
      approvedAt: new Date(now - 60000).toISOString()
    };
    const baseRetirement = {
      sharedClient: SHARED_USER,
      apiClient: API_USER,
      targetBrokerUrl: broker.tlsUrl,
      apiClientDoc,
      apiRole,
      verification: goodVerification,
      connections: goodConnections,
      approval: goodApproval,
      now
    };
    const retirementRefuses = (overrides) => {
      try {
        retirement.assertRetirementAllowed({ ...baseRetirement, ...overrides });
        return false;
      } catch (error) {
        return error instanceof retirement.RetirementRefused;
      }
    };
    record('retirement refuses without replacement API identity', retirementRefuses({ apiClientDoc: null }));
    record('retirement refuses missing API role ACL', retirementRefuses({
      apiRole: { rolename: 'api-server', acls: apiRole.acls.slice(0, 1) }
    }));
    record('retirement refuses verification against another broker', retirementRefuses({
      verification: { ...goodVerification, brokerUrl: 'mqtts://other-broker.invalid:8883' }
    }));
    record('retirement refuses while shared client is still connected', retirementRefuses({
      connections: {
        clients: [
          ...goodConnections.clients,
          { clientId: 'legacy-1', username: SHARED_USER, connected: true }
        ]
      }
    }));
    record('retirement refuses missing approval', retirementRefuses({ approval: null }));
    record('retirement allows complete evidence', (() => {
      const result = retirement.assertRetirementAllowed(baseRetirement);
      return result.allowed === true && result.apiClient === API_USER;
    })());

    // ── M5 broker TLS cipher policy ────────────────────────────────────────
    const configText = fs.readFileSync(broker.configFile, 'utf8');
    record('broker config has exact TLS 1.2 ECDHE/AEAD cipher list',
      configText.includes('ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-CHACHA20-POLY1305:ECDHE-RSA-CHACHA20-POLY1305')
      && !configText.includes('tls_ciphers'));
    record('broker config has exact TLS 1.3 cipher list',
      configText.includes('ciphers_tls1.3 TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256'));

    const opensslHandshake = (cipher) => spawnSync('openssl', [
      's_client', '-connect', `127.0.0.1:${broker.tlsPort}`, '-servername', 'localhost',
      '-tls1_2', '-cipher', cipher
    ], { input: '', encoding: 'utf8', timeout: 8000 });

    const cbc = opensslHandshake('ECDHE-RSA-AES128-SHA');
    const cbcOut = `${cbc.stdout || ''}\n${cbc.stderr || ''}`;
    record('TLS 1.2 CBC-only client is refused',
      !/Cipher is ECDHE-RSA-AES128-SHA/.test(cbcOut) && !/Cipher\s+: ECDHE-RSA-AES128-SHA/.test(cbcOut),
      'CBC suite not negotiated');
    const aead = opensslHandshake('ECDHE-RSA-AES128-GCM-SHA256');
    const aeadOut = `${aead.stdout || ''}\n${aead.stderr || ''}`;
    record('TLS 1.2 ECDHE/AEAD client succeeds',
      /ECDHE-RSA-AES128-GCM-SHA256/.test(aeadOut) && !/Cipher is \(NONE\)/.test(aeadOut),
      'GCM suite negotiated');
  } finally {
    for (const client of clients) {
      try { client.end(true); } catch (_) { /* ignore */ }
    }
    if (server) {
      try { await stopServer(); } catch (_) { /* ignore */ }
    }
    try { await broker.stop(); } catch (_) { /* ignore */ }
  }
}

main()
  .then(() => {
    summary();
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.error(error);
    summary();
    process.exit(1);
  });
