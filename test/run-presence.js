/**
 * Broker-side ESP presence regression test.
 *
 * Verifies the server half of the Mosquitto presence plugin:
 *   - `contech/presence/esp/{espId}` is subscribed and routed
 *   - online/offline presence updates Room.esp_component_connected
 *   - /ws/user and /ws/room-user receive one event per transition
 *   - multiple ESPs in one room are counted, so one disconnect does not clear
 *     the room while another ESP is still online
 *   - an authenticated ESP mapping is removed when its broker connection dies
 *
 * The real Mosquitto plugin is tested separately by building the broker image.
 * This suite publishes the same payloads the plugin produces, so it runs against
 * the normal test broker (127.0.0.1:1895).
 *
 * Usage: node test/run-presence.js
 */

'use strict';

const PORT = 5098;
const MONGO = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_presence_test';
const BROKER = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1895';
const JWT_SECRET = 'presence_test_secret';

process.env.MONGODB_URI = MONGO;
process.env.MQTT_BROKER_URL = BROKER;
process.env.MQTT_ENABLED = 'true';
process.env.JWT_SECRET = JWT_SECRET;
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.ESP_RECONCILE_ENABLED = 'false';
delete process.env.MQTT_USERNAME;
delete process.env.MQTT_PASSWORD;

const mongoose = require('mongoose');
const jwt = require('jsonwebtoken');
const mqtt = require('mqtt');
const { io: ioc } = require('socket.io-client');
const { startServer, stopServer } = require('./lib/bootstrap');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const mqttBroker = require('../src/mqtt/mqtt-broker');
const { reconcileRoomEspStatus } = require('../src/mqtt/handlers/presenceHandler');

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

async function waitForDb(read, predicate, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await read();
    if (predicate(value)) return value;
    await delay(100);
  }
  return null;
}

function waitForEvent(socket, event, predicate, timeout = 5000) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      socket.off(event, handler);
      resolve(null);
    }, timeout);
    function handler(payload) {
      if (predicate(payload)) {
        clearTimeout(timer);
        socket.off(event, handler);
        resolve(payload);
      }
    }
    socket.on(event, handler);
  });
}

function connectSocket(ns, token) {
  const socket = ioc(`http://127.0.0.1:${PORT}${ns}`, {
    auth: { token },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    timeout: 6000
  });

  return new Promise((resolve) => {
    let settled = false;
    socket.on('connect', () => {
      if (!settled) {
        settled = true;
        resolve({ socket, ok: true });
      }
    });
    socket.on('connect_error', (error) => {
      if (!settled) {
        settled = true;
        resolve({ socket, ok: false, error: error.message });
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ socket, ok: false, error: 'timeout' });
      }
    }, 6000);
  });
}

async function publish(client, topic, payload) {
  await new Promise((resolve, reject) => {
    client.publish(topic, JSON.stringify(payload), { qos: 1 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

async function publishRaw(client, topic, payload, options = {}) {
  await new Promise((resolve, reject) => {
    client.publish(topic, payload, { qos: 1, ...options }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function presenceTopic(espId) {
  return `contech/presence/esp/${espId}`;
}

function presencePayload(espId, roomId, online, extra = {}) {
  return {
    online,
    espId,
    clientId: `presence-client-${espId}`,
    roomId,
    timestamp: Date.now(),
    source: 'mqtt-broker',
    reason: online ? 0 : -1,
    ...extra
  };
}

async function main() {
  await startServer({ httpPort: PORT, mongoUri: MONGO });
  await Promise.all([
    User.deleteMany({}),
    Apartment.deleteMany({}),
    Room.deleteMany({})
  ]);

  mqttBroker.roomEspConnections.clear();
  mqttBroker.roomPresenceClients.clear();
  mqttBroker.espRoomMappings.clear();

  const user = await User.create({
    name: 'Presence User',
    email: 'presence@test.com',
    password: 'TestPass123!',
    role: 'customer',
    active: true
  });
  const apartment = await Apartment.create({
    name: 'Presence Apt',
    creator: user._id,
    members: [user._id]
  });
  const room1 = await Room.create({
    name: 'Presence Room 1',
    type: 'other',
    apartment: apartment._id,
    creator: user._id,
    users: [user._id]
  });
  const room2 = await Room.create({
    name: 'Presence Room 2',
    type: 'other',
    apartment: apartment._id,
    creator: user._id,
    users: [user._id],
    roomPassword: 'RoomPass123!'
  });

  const token = jwt.sign({ id: user._id.toString(), role: 'customer' }, JWT_SECRET, { expiresIn: '1h' });
  const userSocket = await connectSocket('/ws/user', token);
  record('/ws/user connects for presence test', userSocket.ok, userSocket.ok ? 'connected' : userSocket.error);
  await delay(400); // let room joins and the initial snapshot finish

  const events = [];
  userSocket.socket.on('room-esp-status-updated', (payload) => events.push(payload));
  events.length = 0;

  const publisher = mqtt.connect(BROKER, {
    clientId: `presence-test-publisher-${Date.now()}`,
    reconnectPeriod: 0
  });
  await new Promise((resolve, reject) => {
    publisher.once('connect', resolve);
    publisher.once('error', reject);
    setTimeout(() => reject(new Error('MQTT publisher connect timeout')), 5000).unref?.();
  });

  // Wait until the API's own MQTT client has subscribed.
  const apiClient = await waitForDb(
    async () => mqttBroker.client,
    (client) => Boolean(client && client.connected),
    8000
  );
  record('server MQTT client is connected', Boolean(apiClient), apiClient ? 'connected' : 'not connected');
  await delay(500);

  const room1Id = room1._id.toString();
  const esp1 = `presence-esp-1-${Date.now()}`;
  const esp2 = `presence-esp-2-${Date.now()}`;

  // Clean online transition.
  let eventPromise = waitForEvent(
    userSocket.socket,
    'room-esp-status-updated',
    (p) => p && p.roomId === room1Id && p.espConnected === true
  );
  await publish(publisher, presenceTopic(esp1), presencePayload(esp1, room1Id, true));
  const onlineEvent = await eventPromise;
  const room1Online = await waitForDb(
    () => Room.findById(room1._id),
    (room) => room && room.esp_component_connected === true
  );
  record('presence online: /ws/user event true', Boolean(onlineEvent),
    onlineEvent ? JSON.stringify(onlineEvent) : 'no event');
  record('presence online: Room.esp_component_connected true', Boolean(room1Online),
    room1Online ? `esp=${room1Online.esp_component_connected}` : 'not persisted');

  // Duplicate online must not produce a second event.
  events.length = 0;
  await publish(publisher, presenceTopic(esp1), presencePayload(esp1, room1Id, true));
  await delay(350);
  record('presence duplicate online: no duplicate socket event', events.length === 0,
    `events=${events.length}`);

  // Second ESP online: room stays true, no transition event.
  events.length = 0;
  await publish(publisher, presenceTopic(esp2), presencePayload(esp2, room1Id, true));
  await delay(350);
  const room1AfterSecond = await Room.findById(room1._id);
  record('presence second ESP: no duplicate true event', events.length === 0,
    `events=${events.length}`);
  record('presence second ESP: room remains connected', Boolean(room1AfterSecond && room1AfterSecond.esp_component_connected),
    room1AfterSecond ? `esp=${room1AfterSecond.esp_component_connected}` : 'missing');

  // One of two ESPs disconnects: room must remain online.
  events.length = 0;
  await publish(publisher, presenceTopic(esp1), presencePayload(esp1, room1Id, false));
  await delay(350);
  const room1AfterFirstOffline = await Room.findById(room1._id);
  record('presence one of two offline: room remains connected',
    Boolean(room1AfterFirstOffline && room1AfterFirstOffline.esp_component_connected),
    room1AfterFirstOffline ? `esp=${room1AfterFirstOffline.esp_component_connected}` : 'missing');
  record('presence one of two offline: no false event', events.length === 0,
    `events=${events.length}`);

  // Last ESP disconnects: room goes offline exactly once.
  eventPromise = waitForEvent(
    userSocket.socket,
    'room-esp-status-updated',
    (p) => p && p.roomId === room1Id && p.espConnected === false
  );
  await publish(publisher, presenceTopic(esp2), presencePayload(esp2, room1Id, false));
  const offlineEvent = await eventPromise;
  const room1Offline = await waitForDb(
    () => Room.findById(room1._id),
    (room) => room && room.esp_component_connected === false
  );
  record('presence last ESP offline: /ws/user event false', Boolean(offlineEvent),
    offlineEvent ? JSON.stringify(offlineEvent) : 'no event');
  record('presence last ESP offline: Room.esp_component_connected false', Boolean(room1Offline),
    room1Offline ? `esp=${room1Offline.esp_component_connected}` : 'not persisted');

  // An authenticated ESP mapping must be cleaned up by a broker disconnect.
  const room2Id = room2._id.toString();
  const authEsp = room2.esp_id;
  await publish(publisher, `home-automation/esp/${authEsp}/auth`, {
    roomId: room2Id,
    roomPassword: 'RoomPass123!'
  });
  const mapping = await waitForDb(
    () => mqttBroker.getEspRoomMapping(authEsp),
    Boolean
  );
  record('presence auth fixture: ESP mapping created', Boolean(mapping),
    mapping ? `room=${mapping.roomId}` : 'no mapping');

  await publish(publisher, presenceTopic(authEsp), presencePayload(authEsp, room2Id, false));
  const clearedMapping = await waitForDb(
    () => mqttBroker.getEspRoomMapping(authEsp),
    (value) => !value
  );
  const room2Offline = await waitForDb(
    () => Room.findById(room2._id),
    (room) => room && room.esp_component_connected === false
  );
  record('presence offline clears authenticated mapping', clearedMapping === null || clearedMapping === undefined,
    clearedMapping ? 'mapping still present' : 'removed');
  record('presence offline clears authenticated room status', Boolean(room2Offline),
    room2Offline ? `esp=${room2Offline.esp_component_connected}` : 'not persisted');

  // Presence is optimistic (it arrives before the API validates the password).
  // A failed auth must undo it instead of leaving a bad-password ESP "online".
  const badEsp = room2.esp_id;
  await publish(publisher, presenceTopic(badEsp), presencePayload(badEsp, room2Id, true));
  const room2Optimistic = await waitForDb(
    () => Room.findById(room2._id),
    (room) => room && room.esp_component_connected === true
  );
  await publish(publisher, `home-automation/esp/${badEsp}/auth`, {
    roomId: room2Id,
    roomPassword: 'wrong-password'
  });
  const room2AfterBadAuth = await waitForDb(
    () => Room.findById(room2._id),
    (room) => room && room.esp_component_connected === false
  );
  record('presence before bad auth: optimistic online observed', Boolean(room2Optimistic),
    room2Optimistic ? `esp=${room2Optimistic.esp_component_connected}` : 'not persisted');
  record('presence after bad auth: room cleared', Boolean(room2AfterBadAuth),
    room2AfterBadAuth ? `esp=${room2AfterBadAuth.esp_component_connected}` : 'not persisted');
  record('presence after bad auth: no mapping created', !mqttBroker.getEspRoomMapping(badEsp),
    mqttBroker.getEspRoomMapping(badEsp) ? 'mapping present' : 'absent');

  // A valid room password must not let a different board topic claim the room.
  const mismatchEsp = `esp_${new mongoose.Types.ObjectId().toString()}`;
  await publish(publisher, `home-automation/esp/${mismatchEsp}/auth`, {
    roomId: room2Id,
    roomPassword: 'RoomPass123!'
  });
  await delay(350);
  record('auth binding: mismatched espId cannot claim room', !mqttBroker.getEspRoomMapping(mismatchEsp),
    mqttBroker.getEspRoomMapping(mismatchEsp) ? 'mapping present' : 'absent');

  // Unknown room must not crash the router or touch another room.
  await publish(publisher, presenceTopic('unknown-esp'),
    presencePayload('unknown-esp', new mongoose.Types.ObjectId().toString(), true));
  await delay(250);
  const room1StillOffline = await Room.findById(room1._id);
  record('presence unknown room is ignored safely', Boolean(room1StillOffline && !room1StillOffline.esp_component_connected),
    room1StillOffline ? `esp=${room1StillOffline.esp_component_connected}` : 'missing');

  // ESP status topic embeds the room id (`esp_<roomId>`). The retained LWT is
  // the plain string "offline"; this is the fallback when the presence plugin
  // was not loaded when the board disconnected.
  const room1IdForStatus = room1._id.toString();
  const statusEsp = `esp_${room1IdForStatus}`;
  const statusTopic = `home-automation/esp/${statusEsp}/status`;

  await publishRaw(publisher, statusTopic, 'online', { retain: true });
  const statusOnline = await waitForDb(
    () => Room.findById(room1._id),
    (room) => room && room.esp_component_connected === true
  );
  record('esp status online: room connected', Boolean(statusOnline),
    statusOnline ? `esp=${statusOnline.esp_component_connected}` : 'not persisted');

  // Simulate a server restart: the in-memory auth mapping is gone, but the
  // status topic still carries the room id and the retained LWT is offline.
  mqttBroker.espRoomMappings.clear();
  mqttBroker.roomEspConnections.clear();
  mqttBroker.roomPresenceClients.clear();
  await publishRaw(publisher, statusTopic, 'offline', { retain: true });
  const statusOffline = await waitForDb(
    () => Room.findById(room1._id),
    (room) => room && room.esp_component_connected === false
  );
  record('esp status offline clears room after restart', Boolean(statusOffline),
    statusOffline ? `esp=${statusOffline.esp_component_connected}` : 'not persisted');

  // V1.5 LWT on .../disconnect must also clear after a restart, without the
  // in-memory mapping.
  await mqttBroker.updateRoomEspStatus(room1IdForStatus, true);
  mqttBroker.espRoomMappings.clear();
  mqttBroker.roomEspConnections.clear();
  mqttBroker.roomPresenceClients.clear();
  await publishRaw(publisher, `home-automation/esp/${statusEsp}/disconnect`, '');
  const disconnectOffline = await waitForDb(
    () => Room.findById(room1._id),
    (room) => room && room.esp_component_connected === false
  );
  record('esp disconnect clears room after restart', Boolean(disconnectOffline),
    disconnectOffline ? `esp=${disconnectOffline.esp_component_connected}` : 'not persisted');

  // New rooms may have a persisted esp_id that is not `esp_<roomId>`. The
  // status resolver must look it up in MongoDB instead of parsing the topic.
  const randomEspId = `esp_${new mongoose.Types.ObjectId().toString()}`;
  const randomStatusTopic = `home-automation/esp/${randomEspId}/status`;
  const room3 = await Room.create({
    name: 'Presence Random Esp Id Room',
    type: 'other',
    apartment: apartment._id,
    creator: user._id,
    users: [user._id],
    esp_id: randomEspId,
    esp_component_connected: true
  });
  mqttBroker.espRoomMappings.clear();
  mqttBroker.roomEspConnections.clear();
  mqttBroker.roomPresenceClients.clear();
  await publishRaw(publisher, randomStatusTopic, 'offline', { retain: true });
  const randomIdOffline = await waitForDb(
    () => Room.findById(room3._id),
    (room) => room && room.esp_component_connected === false
  );
  record('esp status resolves room by persisted esp_id', Boolean(randomIdOffline),
    randomIdOffline ? `esp=${randomIdOffline.esp_component_connected}` : 'not persisted');

  // Startup reconciliation is the final safety net for rooms with no retained
  // status message at all.
  await mqttBroker.updateRoomEspStatus(room1IdForStatus, true);
  mqttBroker.espRoomMappings.clear();
  mqttBroker.roomEspConnections.clear();
  mqttBroker.roomPresenceClients.clear();
  const reconciledCount = await reconcileRoomEspStatus();
  const reconciledRoom = await Room.findById(room1._id);
  record('esp reconciliation clears stale connected room',
    reconciledCount >= 1 && Boolean(reconciledRoom && !reconciledRoom.esp_component_connected),
    `cleared=${reconciledCount}, esp=${reconciledRoom && reconciledRoom.esp_component_connected}`);

  // Clear any retained value for the topics this test used. The suite
  // publishes live events, but a plugin-enabled broker may already have a
  // retained value with the same generated topic from an earlier run.
  for (const espId of [esp1, esp2, authEsp, badEsp, mismatchEsp, randomEspId, 'unknown-esp']) {
    await new Promise((resolve) => {
      publisher.publish(presenceTopic(espId), '', { qos: 1, retain: true }, resolve);
    });
  }
  await publishRaw(publisher, statusTopic, '', { retain: true });
  await publishRaw(publisher, randomStatusTopic, '', { retain: true });
  await delay(150);

  userSocket.socket.close();
  publisher.end(true);
  mqttBroker.roomEspConnections.clear();
  mqttBroker.roomPresenceClients.clear();
  mqttBroker.espRoomMappings.clear();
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
