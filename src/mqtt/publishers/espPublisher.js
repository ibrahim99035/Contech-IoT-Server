/**
 * ESP-facing MQTT publishers.
 * Sends auth/compact responses and room state updates to ESP devices.
 * Every publish passes through the application-layer shared-account guard
 * before using the API's broker identity.
 * @module mqtt/publishers/espPublisher
 */

const mongoose = require('mongoose');
const Room = require('../../models/Room');
const { context } = require('../context');
const { topics } = require('../topics');
const logger = require('../../config/logger');
const { assertRoomPublishAllowed, guardEspPublish } = require('../../services/sharedAccountGuard');

async function publishEspAuthResponse(espId, response, options = {}) {
  await guardEspPublish(espId, options);
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishEspAuthResponse)');
    return false;
  }
  context.client.publish(topics.espAuthResponse(espId), JSON.stringify(response), { qos: 1 });
  return true;
}

async function publishEspCompactResponse(espId, response, options = {}) {
  await guardEspPublish(espId, options);
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishEspCompactResponse)');
    return false;
  }
  context.client.publish(topics.espCompactResponse(espId), JSON.stringify(response), { qos: 1 });
  return true;
}

/**
 * Publish a single device state update to ESP devices in a room.
 */
async function publishEspStateUpdate(roomId, deviceId, newState, deviceOrder) {
  await assertRoomPublishAllowed(roomId);
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishEspStateUpdate)');
    return false;
  }

  const stateUpdate = {
    deviceId,
    deviceOrder,
    state: newState,
    compactState: `${deviceOrder}${newState === 'on' ? '1' : '0'}`,
    timestamp: new Date()
  };

  context.client.publish(topics.espRoomStateUpdate(roomId), JSON.stringify(stateUpdate), { qos: 1 });
  logger.debug('Published state update to ESP devices in room', { roomId, deviceOrder, newState });
  return true;
}

/**
 * Publish a bulk room state update to ESP devices.
 */
async function publishEspRoomStateUpdate(roomId, updatedDevices) {
  await assertRoomPublishAllowed(roomId);
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishEspRoomStateUpdate)');
    return false;
  }

  const roomUpdate = {
    roomId,
    updates: updatedDevices.map((d) => ({
      deviceId: d.deviceId,
      order: d.order ?? d.deviceOrder,
      state: d.state,
      compactState: `${d.order ?? d.deviceOrder}${d.state === 'on' ? '1' : '0'}`
    })),
    timestamp: new Date()
  };

  context.client.publish(topics.espRoomBulkUpdate(roomId), JSON.stringify(roomUpdate), { qos: 1 });
  logger.debug('Published bulk update to ESP devices in room', { roomId, count: updatedDevices.length });
  return true;
}

/**
 * Publish a room command on the room command tree. The application-layer
 * shared-account guard runs before any publish, so a provisioned (or failed)
 * room cannot be commanded under the shared broker identity.
 * @param {string} roomId
 * @param {string|object} payload
 * @returns {Promise<boolean>}
 */
async function publishRoomCommand(roomId, payload) {
  await assertRoomPublishAllowed(roomId);
  if (mongoose.Types.ObjectId.isValid(String(roomId))) {
    const room = await Room.findById(roomId).select('mqttProvisioningStatus').lean();
    if (room && room.mqttProvisioningStatus === 'failed') {
      const error = new Error('MQTT provisioning failed for this board; the room is out of the command path.');
      error.code = 'PROVISIONING_REFUSED';
      error.statusCode = 503;
      error.isOperational = true;
      throw error;
    }
  }
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishRoomCommand)');
    return false;
  }
  const body = typeof payload === 'string' ? payload : JSON.stringify(payload ?? {});
  return new Promise((resolve, reject) => {
    context.client.publish(topics.roomCommand(roomId), body, { qos: 1 }, (error) => {
      if (error) return reject(error);
      return resolve(true);
    });
  });
}

/**
 * Publish a task update to ESP devices in a room.
 */
async function publishEspTaskUpdate(roomId, taskData) {
  await assertRoomPublishAllowed(roomId);
  if (!context.client || !context.client.connected) {
    logger.error('MQTT client not connected (publishEspTaskUpdate)');
    return false;
  }

  context.client.publish(
    topics.espRoomTaskUpdate(roomId),
    JSON.stringify({
      taskId: taskData._id,
      deviceId: taskData.device._id,
      deviceOrder: taskData.device.order,
      status: taskData.status,
      message: taskData.message,
      timestamp: new Date()
    }),
    { qos: 1 }
  );
  return true;
}

module.exports = {
  publishEspAuthResponse,
  publishEspCompactResponse,
  publishEspStateUpdate,
  publishEspRoomStateUpdate,
  publishRoomCommand,
  publishEspTaskUpdate
};
