/**
 * User/room-facing MQTT publishers.
 * Publishes device and room state changes (so ESP devices and downstream
 * subscribers receive user-initiated updates). Every publish passes through
 * the application-layer shared-account guard before using the API identity.
 * @module mqtt/publishers/devicePublisher
 */

const { context } = require('../context');
const { topics } = require('../topics');
const { normalizeState } = require('../../websockets/utils/stateUtils');
const { createEchoId } = require('../echoGuard');
const Device = require('../../models/Device');
const { publishEspStateUpdate, publishEspRoomStateUpdate } = require('./espPublisher');
const {
  assertRoomPublishAllowed,
  guardDevicePublish
} = require('../../services/sharedAccountGuard');
const logger = require('../../config/logger');

async function findDeviceRoom(deviceId, roomHint) {
  if (roomHint) return { room: roomHint, order: null };
  try {
    const device = await Device.findById(deviceId).select('room order').lean();
    return device || null;
  } catch {
    return null;
  }
}

/**
 * Publish a device state update to MQTT (called when users change states).
 * @param {string} deviceId
 * @param {string} state
 * @param {object} [options]
 * @param {boolean} [options.publishEsp=true] - also fan out to ESP room topics
 * @param {boolean} [options.suppressEcho=false] - tag this publish so the server
 *   ignores its own inbound copy (caller already applied DB/Socket.IO updates)
 */
async function publishDeviceState(deviceId, state, options = {}) {
  const { publishEsp = true, suppressEcho = false, ...payloadOptions } = options;

  const device = await findDeviceRoom(deviceId, options.room ? String(options.room) : null);
  const roomId = device && device.room ? String(device.room) : null;
  await guardDevicePublish(deviceId, { roomId });

  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishDeviceState)');
    return false;
  }

  const payload = {
    state: normalizeState(state),
    timestamp: new Date(),
    ...payloadOptions
  };

  if (suppressEcho) {
    payload.echoId = createEchoId();
  }

  context.client.publish(topics.deviceState(deviceId), JSON.stringify(payload), { qos: 1, retain: true });
  logger.debug('Published state to device via MQTT', { deviceId, state: payload.state });

  if (!publishEsp) return true;

  // Also notify ESP devices if this device belongs to a room
  if (roomId) {
    await publishEspStateUpdate(roomId, deviceId, normalizeState(state), device.order);
  }
  return true;
}

/**
 * Publish a room devices state update to MQTT.
 * @param {string} roomId
 * @param {Array<{deviceId: string, state: string}>} updates
 * @param {object} [options]
 * @param {boolean} [options.publishEsp=true] - also fan out to ESP room topics
 * @param {boolean} [options.suppressEcho=false] - tag this publish so the server
 *   ignores its own inbound copy (caller already applied DB/Socket.IO updates)
 */
async function publishRoomState(roomId, updates, options = {}) {
  const { publishEsp = true, suppressEcho = false, ...payloadOptions } = options;

  await assertRoomPublishAllowed(roomId);

  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishRoomState)');
    return false;
  }

  const payload = {
    updates: updates.map((update) => ({
      deviceId: update.deviceId,
      state: normalizeState(update.state)
    })),
    timestamp: new Date(),
    ...payloadOptions
  };

  if (suppressEcho) {
    payload.echoId = createEchoId();
  }

  context.client.publish(topics.roomState(roomId), JSON.stringify(payload), { qos: 1 });
  logger.debug('Published state updates for room via MQTT', { roomId, count: updates.length });

  if (!publishEsp) return true;

  // Also create ESP-friendly updates
  try {
    const devices = await Device.find({
      _id: { $in: updates.map((u) => u.deviceId) },
      room: roomId
    });

    const espUpdates = devices.map((device) => {
      const update = updates.find((u) => u.deviceId.toString() === device._id.toString());
      return {
        deviceId: device._id,
        state: normalizeState(update.state),
        order: device.order
      };
    });

    if (espUpdates.length > 0) {
      await publishEspRoomStateUpdate(roomId, espUpdates);
    }
  } catch (err) {
    logger.error('Error finding devices for ESP room notification', { error: err.message });
  }
  return true;
}

/**
 * Publish a task notification for a device, guarded by the room's credential
 * status (resolved from the device record).
 */
async function publishDeviceTask(deviceId, taskPayload, options = {}) {
  const device = await findDeviceRoom(deviceId, options.roomId ? String(options.roomId) : null);
  const roomId = options.roomId || (device && device.room ? String(device.room) : null);
  await guardDevicePublish(deviceId, { roomId });
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishDeviceTask)');
    return false;
  }
  context.client.publish(
    `home-automation/${deviceId}/task`,
    JSON.stringify(taskPayload),
    { qos: 1 }
  );
  return true;
}

/**
 * Publish a retained device online/offline status, guarded by room status.
 */
async function publishDeviceStatus(deviceId, statusPayload, options = {}) {
  const device = await findDeviceRoom(deviceId, options.roomId ? String(options.roomId) : null);
  const roomId = options.roomId || (device && device.room ? String(device.room) : null);
  await guardDevicePublish(deviceId, { roomId });
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishDeviceStatus)');
    return false;
  }
  context.client.publish(
    topics.deviceStatus(deviceId),
    JSON.stringify(statusPayload),
    { qos: 1, retain: true }
  );
  return true;
}

module.exports = {
  publishDeviceState,
  publishRoomState,
  publishDeviceTask,
  publishDeviceStatus
};
