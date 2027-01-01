/**
 * Application-layer shared-account guard (defence in depth, not isolation).
 *
 * The broker authorises whatever credential connects; this guard only stops
 * the API from acting on a room's behalf through the shared legacy account
 * once that room has per-board credentials, and makes the mistake visible via
 * a persisted refusal counter and timestamp.
 *
 * It is NOT broker-level isolation and does not replace disabling the shared
 * account at the broker.
 *
 * @module services/sharedAccountGuard
 */

'use strict';

const mongoose = require('mongoose');
const Room = require('../models/Room');
const Device = require('../models/Device');
const MqttGuardState = require('../models/MqttGuardState');
const { context } = require('../mqtt/context');
const logger = require('../config/logger');

const SHARED_USERNAME_DEFAULT = 'contech';
const GUARD_KEY = 'default';
const PROVISIONED_STATUSES = new Set(['ready', 'failed', 'active']);

class SharedAccountRefused extends Error {
  constructor(roomId, detail) {
    super(detail || `shared account is not allowed for room ${roomId}: the room has per-board credentials`);
    this.name = 'SharedAccountRefused';
    this.code = 'SHARED_ACCOUNT_REFUSED';
    this.error = 'shared_account_refused';
    this.roomId = roomId ? String(roomId) : null;
    this.httpStatus = 403;
    this.statusCode = 403;
    this.isOperational = true;
  }
}

function sharedAccountUsername() {
  return process.env.MQTT_SHARED_USERNAME || SHARED_USERNAME_DEFAULT;
}

function configuredApiUsername() {
  return process.env.MQTT_API_USERNAME || process.env.MQTT_USERNAME || null;
}

/**
 * Username the API is actually publishing under. Prefer the connected client
 * options, then the configured identity. Returns null when unknown.
 */
function currentPublisherUsername() {
  const client = context && context.client;
  if (client && client.options && client.options.username) {
    return client.options.username;
  }
  return configuredApiUsername();
}

function isSharedPublisher(username = currentPublisherUsername()) {
  return Boolean(username) && username === sharedAccountUsername();
}

function isProvisionedStatus(status) {
  return PROVISIONED_STATUSES.has(String(status || ''));
}

async function recordSharedAccountRefusal(roomId) {
  const now = new Date();
  try {
    await MqttGuardState.findOneAndUpdate(
      { key: GUARD_KEY },
      {
        $inc: { sharedAccountRefusedTotal: 1 },
        $set: {
          lastSharedUseAt: now,
          lastRefusedRoomId: roomId ? String(roomId) : null
        }
      },
      { upsert: true, new: true, setDefaultsOnInsert: true }
    );
  } catch (error) {
    // A refused publish still has to stay refused even if the observable
    // counter could not be persisted (for example during a DB hiccup).
    logger.error('Could not persist shared-account guard refusal counter', {
      roomId: roomId ? String(roomId) : null,
      error: error.message
    });
  }
}

async function findRoomStatus(roomId) {
  if (!roomId) return null;
  const id = String(roomId);
  if (!mongoose.Types.ObjectId.isValid(id)) return null;
  return Room.findById(id)
    .select('mqttProvisioningStatus mqttUsername')
    .lean();
}

/**
 * Refuse publishing on behalf of a room when the publisher is the shared
 * account and the room has per-board credentials (ready or failed).
 *
 * @param {string|object} roomIdOrRoom - room id or a room document
 * @param {{username?: string}} [options]
 * @returns {Promise<{allowed: boolean, reason?: string}>}
 */
async function assertRoomPublishAllowed(roomIdOrRoom, options = {}) {
  const username = options.username !== undefined ? options.username : currentPublisherUsername();
  if (!isSharedPublisher(username)) {
    return { allowed: true, reason: 'not-shared-publisher' };
  }

  let roomId = roomIdOrRoom;
  let room = null;
  if (roomIdOrRoom && typeof roomIdOrRoom === 'object' && !(roomIdOrRoom instanceof mongoose.Types.ObjectId)) {
    room = roomIdOrRoom;
    roomId = room._id || null;
  } else if (roomIdOrRoom) {
    roomId = typeof roomIdOrRoom === 'object' && roomIdOrRoom.toString
      ? roomIdOrRoom.toString()
      : roomIdOrRoom;
  }

  if (!room) {
    room = await findRoomStatus(roomId);
  }
  if (!room) {
    return { allowed: true, reason: 'unknown-room' };
  }

  if (isProvisionedStatus(room.mqttProvisioningStatus)) {
    await recordSharedAccountRefusal(room._id || roomId);
    logger.warn('Shared MQTT account refused for room with per-board credentials', {
      roomId: room._id ? String(room._id) : String(roomId),
      credentialStatus: room.mqttProvisioningStatus
    });
    throw new SharedAccountRefused(room._id ? String(room._id) : String(roomId));
  }

  return { allowed: true, reason: 'room-has-no-per-board-credentials' };
}

/**
 * Reference-compatible alias. Accepts either a room document supplied by the
 * caller or resolves the room from MongoDB by roomId.
 */
async function assertClientAllowedForRoom(input = {}) {
  const { username, roomId, room } = input;
  if (username !== undefined && username !== sharedAccountUsername()) {
    return { allowed: true, reason: 'not-shared-publisher' };
  }
  return assertRoomPublishAllowed(room || roomId, { username });
}

async function resolveRoomIdForDevice(deviceId) {
  if (!deviceId || !mongoose.Types.ObjectId.isValid(String(deviceId))) return null;
  try {
    const device = await Device.findById(deviceId).select('room').lean();
    return device && device.room ? String(device.room) : null;
  } catch {
    return null;
  }
}

async function resolveRoomIdForEsp(espId) {
  if (!espId) return null;
  const boardId = String(espId);
  try {
    const byEsp = await Room.findOne({ esp_id: boardId }).select('_id').lean();
    if (byEsp) return String(byEsp._id);
    if (boardId.startsWith('esp_')) {
      const candidate = boardId.slice(4);
      if (mongoose.Types.ObjectId.isValid(candidate)) {
        const byId = await Room.findById(candidate).select('_id').lean();
        if (byId) return String(byId._id);
      }
    }
  } catch {
    // Unknown/broken identity: let the caller proceed only when the room is
    // not resolvable; refusal requires knowing the room has credentials.
  }
  return null;
}

async function guardDevicePublish(deviceId, options = {}) {
  const username = options.username !== undefined ? options.username : currentPublisherUsername();
  if (!isSharedPublisher(username)) return { allowed: true, reason: 'not-shared-publisher' };
  const roomId = options.roomId || await resolveRoomIdForDevice(deviceId);
  return assertRoomPublishAllowed(roomId, { ...options, username });
}

async function guardEspPublish(espId, options = {}) {
  const username = options.username !== undefined ? options.username : currentPublisherUsername();
  if (!isSharedPublisher(username)) return { allowed: true, reason: 'not-shared-publisher' };
  if (options.roomId) return assertRoomPublishAllowed(options.roomId, { ...options, username });
  const roomId = await resolveRoomIdForEsp(espId);
  return assertRoomPublishAllowed(roomId, { ...options, username });
}

/**
 * Persisted guard state for the admin dashboard.
 * @returns {Promise<{sharedAccountRefusedTotal: number, lastSharedUseAt: Date|null, lastRefusedRoomId: string|null}>}
 */
async function getSharedAccountGuardState() {
  const doc = await MqttGuardState.findOne({ key: GUARD_KEY }).lean();
  return {
    sharedAccountRefusedTotal: doc ? Number(doc.sharedAccountRefusedTotal || 0) : 0,
    lastSharedUseAt: doc ? doc.lastSharedUseAt || null : null,
    lastRefusedRoomId: doc ? doc.lastRefusedRoomId || null : null
  };
}

module.exports = {
  SHARED_USERNAME_DEFAULT,
  SharedAccountRefused,
  sharedAccountUsername,
  configuredApiUsername,
  currentPublisherUsername,
  isSharedPublisher,
  isProvisionedStatus,
  recordSharedAccountRefusal,
  assertRoomPublishAllowed,
  assertClientAllowedForRoom,
  guardDevicePublish,
  guardEspPublish,
  resolveRoomIdForDevice,
  resolveRoomIdForEsp,
  getSharedAccountGuardState
};
