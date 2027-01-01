/**
 * Shared voice-control service used by every assistant adapter.
 *
 * Authorization always goes through accessService, so a linked assistant has
 * exactly the same household permissions as the user's app session. Adapters
 * only translate intents/directives to the normalized commands below.
 */

'use strict';

const Organization = require('../../models/Organization');
const OrganizationMember = require('../../models/OrganizationMember');
const Apartment = require('../../models/Apartment');
const ApartmentMembership = require('../../models/ApartmentMembership');
const Room = require('../../models/Room');
const Device = require('../../models/Device');
const VoiceAuditLog = require('../../models/VoiceAuditLog');
const accessService = require('../accessService');
const mqttBroker = require('../../mqtt/mqtt-broker');
const logger = require('../../config/logger');
const { AppError } = require('../../middleware/errorHandler');

const SUPPORTED_TYPES = new Set(['light', 'switch', 'outlet']);

function isSupportedType(type) {
  return SUPPORTED_TYPES.has(String(type || '').toLowerCase());
}

function canControl(access) {
  if (!access) return false;
  if (access.isPlatformAdmin) return true;
  return accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_CONTROL) ||
    accessService.hasPermission(access, accessService.PERMISSIONS.DEVICE_CONTROL_ALL);
}

function idEquals(a, b) {
  return Boolean(a && b && String(a) === String(b));
}

function includesId(list, id) {
  return Array.isArray(list) && list.some((item) => idEquals(item, id));
}

async function addApartmentIds(target, ids) {
  for (const id of ids || []) target.add(String(id));
}

/**
 * Enumerate candidate apartments for a user. Candidates are verified one by
 * one through resolveApartmentAccess below, so this is a hint list, not an
 * authorization decision.
 */
async function candidateApartmentIds(user) {
  const ids = new Set();

  const [legacy, unitMemberships, ownedOrganizations] = await Promise.all([
    Apartment.find({
      $or: [{ creator: user._id }, { members: user._id }]
    }).distinct('_id'),
    ApartmentMembership.find({ user: user._id, status: 'active' }).distinct('apartment'),
    Organization.find({ owner: user._id, status: 'active' }).distinct('_id')
  ]);

  await addApartmentIds(ids, legacy);
  await addApartmentIds(ids, unitMemberships);

  for (const organizationId of ownedOrganizations) {
    await addApartmentIds(ids, await Apartment.find({ organization: organizationId }).distinct('_id'));
  }

  const orgMemberships = await OrganizationMember.find({
    user: user._id,
    status: 'active'
  }).lean();

  for (const membership of orgMemberships) {
    const scope = membership.scope || { type: 'all' };
    if (!scope.type || scope.type === 'all') {
      await addApartmentIds(ids, await Apartment.find({ organization: membership.organization }).distinct('_id'));
    } else if (scope.type === 'apartments') {
      await addApartmentIds(ids, scope.apartmentIds || []);
    } else if (scope.type === 'properties') {
      await addApartmentIds(ids, await Apartment.find({
        organization: membership.organization,
        property: { $in: scope.propertyIds || [] }
      }).distinct('_id'));
    }
  }

  return Array.from(ids);
}

/**
 * Devices the linked user may control by voice right now.
 *
 * Residents only get rooms/devices explicitly assigned to them, matching
 * accessService.resolveDeviceAccess(). Portfolio staff see their scoped units.
 */
async function listControllableDevices(user) {
  const candidateIds = await candidateApartmentIds(user);
  if (candidateIds.length === 0) return [];

  const apartmentAccessById = new Map();
  const accessibleApartmentIds = [];

  for (const apartmentId of candidateIds) {
    const access = await accessService.resolveApartmentAccess(user, apartmentId);
    if (access && canControl(access)) {
      apartmentAccessById.set(String(apartmentId), access);
      accessibleApartmentIds.push(apartmentId);
    }
  }

  if (accessibleApartmentIds.length === 0) return [];

  const rooms = await Room.find({ apartment: { $in: accessibleApartmentIds } })
    .select('name apartment users creator')
    .lean();
  if (rooms.length === 0) return [];

  const roomById = new Map(rooms.map((room) => [String(room._id), room]));
  const devices = await Device.find({
    room: { $in: rooms.map((room) => room._id) },
    active: true
  }).lean();

  const result = [];
  for (const device of devices) {
    if (!isSupportedType(device.type)) continue;

    const room = roomById.get(String(device.room));
    if (!room) continue;

    const access = apartmentAccessById.get(String(room.apartment));
    if (!access) continue;

    const seesAll = access.isPlatformAdmin ||
      Boolean(access.orgRole) ||
      ['owner', 'manager'].includes(access.unitRole);

    if (!seesAll) {
      const roomVisible = includesId(room.users, user._id) || idEquals(room.creator, user._id);
      const deviceVisible = includesId(device.users, user._id) || idEquals(device.creator, user._id);
      if (!roomVisible || !deviceVisible) continue;
    }

    result.push({ device, room, access });
  }

  result.sort((a, b) => {
    const roomCompare = String(a.room.name).localeCompare(String(b.room.name));
    if (roomCompare !== 0) return roomCompare;
    return Number(a.device.order || 0) - Number(b.device.order || 0);
  });

  return result;
}

async function getControllableDevice(user, deviceId) {
  const access = await accessService.resolveDeviceAccess(user, deviceId);
  if (!access) {
    throw new AppError('Device not found', 404, 'DEVICE_NOT_FOUND');
  }
  if (!canControl(access)) {
    throw new AppError('Access denied to this device', 403, 'FORBIDDEN');
  }

  const device = await Device.findById(deviceId);
  if (!device || !device.active) {
    throw new AppError('Device not found', 404, 'DEVICE_NOT_FOUND');
  }
  if (!isSupportedType(device.type)) {
    throw new AppError('Device is not controllable by voice', 400, 'DEVICE_NOT_SUPPORTED');
  }

  const room = await Room.findById(device.room).select('name apartment users creator');
  return { device, room, access };
}

function serializeState(device) {
  const state = {
    online: Boolean(device.isOnline),
    on: device.status === 'on'
  };

  if (device.capabilities && device.capabilities.brightness) {
    state.brightness = Number(device.brightness ?? 0);
  }

  if (device.capabilities && device.capabilities.color && device.color) {
    const color = {};
    if (device.color.spectrumRgb !== undefined && device.color.spectrumRgb !== null) {
      color.spectrumRgb = device.color.spectrumRgb;
    }
    if (device.color.temperatureK !== undefined && device.color.temperatureK !== null) {
      color.temperatureK = device.color.temperatureK;
    }
    if (Object.keys(color).length > 0) state.color = color;
  }

  return state;
}

async function getState(user, deviceId) {
  const { device } = await getControllableDevice(user, deviceId);
  return serializeState(device);
}

function normalizeBrightness(value) {
  const brightness = Number(value);
  if (!Number.isFinite(brightness)) {
    throw new AppError('Brightness must be a number', 400, 'INVALID_BRIGHTNESS');
  }
  return Math.max(0, Math.min(100, Math.round(brightness)));
}

function normalizeColor(params) {
  if (!params || typeof params !== 'object') {
    throw new AppError('Color value is required', 400, 'INVALID_COLOR');
  }

  const color = {};
  if (params.spectrumRgb !== undefined && params.spectrumRgb !== null) {
    const rgb = Number(params.spectrumRgb);
    if (!Number.isInteger(rgb) || rgb < 0 || rgb > 0xffffff) {
      throw new AppError('spectrumRgb must be an integer between 0 and 16777215', 400, 'INVALID_COLOR');
    }
    color.spectrumRgb = rgb;
  }
  if (params.temperatureK !== undefined && params.temperatureK !== null) {
    const kelvin = Number(params.temperatureK);
    if (!Number.isFinite(kelvin) || kelvin < 1000 || kelvin > 10000) {
      throw new AppError('temperatureK must be between 1000 and 10000', 400, 'INVALID_COLOR');
    }
    color.temperatureK = Math.round(kelvin);
  }

  if (Object.keys(color).length === 0) {
    throw new AppError('Color value is required', 400, 'INVALID_COLOR');
  }
  return color;
}

/**
 * Emit the same socket events the app already consumes for app/MQTT updates.
 * ESP fan-out happens inside publishDeviceState, so only the established
 * client-facing events are emitted here.
 */
function emitState(io, device, room, platform, user) {
  if (!io) return;
  const roomId = room ? String(room._id) : null;
  const espConnected = roomId &&
    mqttBroker.roomEspConnections.has(roomId) &&
    mqttBroker.roomEspConnections.get(roomId).size > 0;

  const base = {
    deviceId: String(device._id),
    state: device.status,
    updatedBy: 'voice',
    platform,
    userId: String(user._id)
  };

  io.of('/ws/device').to(`device:${device._id}`).emit('state-update', base);
  io.of('/ws/user').to(`device:${device._id}`).emit('state-updated', {
    ...base,
    roomId,
    espConnected: Boolean(espConnected)
  });

  if (roomId) {
    io.of('/ws/room-user').to(`room:${roomId}`).emit('room-devices-updated', {
      roomId,
      updates: [{ deviceId: device._id, state: device.status }],
      updatedBy: 'voice',
      platform,
      userId: String(user._id)
    });
  }
}

async function recordAudit(entry) {
  try {
    await VoiceAuditLog.create(entry);
  } catch (error) {
    logger.warn('Failed to write voice audit log', { error: error.message });
  }
}

/**
 * Execute a normalized voice command.
 *
 * @param {object} options
 * @param {'google'|'alexa'} options.platform
 * @param {object} options.user
 * @param {string} options.deviceId
 * @param {'on'|'off'|'brightness'|'color'} options.command
 * @param {object} [options.params]
 * @param {string} [options.requestId]
 * @param {object} [options.io]
 */
async function executeCommand({ platform, user, deviceId, command, params, requestId, io }) {
  const startedAt = Date.now();
  let device = null;
  let room = null;

  try {
    const resolved = await getControllableDevice(user, deviceId);
    device = resolved.device;
    room = resolved.room;

    if (!device.isOnline) {
      throw new AppError('Device is offline', 409, 'DEVICE_OFFLINE');
    }

    const changed = {};

    if (command === 'on' || command === 'off') {
      device.status = command;
      changed.status = command;
    } else if (command === 'brightness') {
      if (!device.capabilities || !device.capabilities.brightness) {
        throw new AppError('Device does not support brightness', 400, 'UNSUPPORTED_COMMAND');
      }
      const brightness = normalizeBrightness(params && params.brightness);
      device.brightness = brightness;
      device.status = brightness > 0 ? 'on' : 'off';
      changed.brightness = brightness;
      changed.status = device.status;
    } else if (command === 'color') {
      if (!device.capabilities || !device.capabilities.color) {
        throw new AppError('Device does not support color', 400, 'UNSUPPORTED_COMMAND');
      }
      device.color = normalizeColor(params && params.color);
      device.status = 'on';
      changed.color = device.color;
      changed.status = 'on';
    } else {
      throw new AppError('Unsupported voice command', 400, 'UNSUPPORTED_COMMAND');
    }

    await device.save();

    await mqttBroker.publishDeviceState(device._id, device.status, {
      updatedBy: 'voice',
      platform,
      userId: String(user._id),
      ...changed,
      suppressEcho: true
    });

    const state = serializeState(device);
    emitState(io, device, room, platform, user);

    await recordAudit({
      platform,
      user: user._id,
      device: device._id,
      apartment: room ? room.apartment : undefined,
      room: room ? room._id : undefined,
      command,
      params: params || undefined,
      result: 'success',
      requestId,
      latencyMs: Date.now() - startedAt
    });

    return state;
  } catch (error) {
    await recordAudit({
      platform,
      user: user._id,
      device: device ? device._id : undefined,
      apartment: room ? room.apartment : undefined,
      room: room ? room._id : undefined,
      command,
      params: params || undefined,
      result: 'error',
      errorCode: error.code || 'VOICE_COMMAND_FAILED',
      requestId,
      latencyMs: Date.now() - startedAt
    });
    throw error;
  }
}

module.exports = {
  SUPPORTED_TYPES,
  isSupportedType,
  canControl,
  listControllableDevices,
  getControllableDevice,
  getState,
  serializeState,
  executeCommand
};
