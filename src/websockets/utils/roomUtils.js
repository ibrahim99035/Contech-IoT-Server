const Room = require('../../models/Room');
const Device = require('../../models/Device');
const Apartment = require('../../models/Apartment');
const ApartmentMembership = require('../../models/ApartmentMembership');
const OrganizationMember = require('../../models/OrganizationMember');
const accessService = require('../../services/accessService');
const logger = require('../../config/logger');

/**
 * Resolve all rooms a user can read. Personal rooms stay array-based;
 * portfolio staff see every room in their organization; unit owners,
 * managers, and viewers see every room in their unit; residents only see
 * rooms they were assigned to.
 */
async function getUserRooms(user) {
  const userId = user._id;
  const roomIds = new Set();

  const personalRooms = await Room.find({
    $or: [{ creator: userId }, { users: userId }]
  }).select('_id');
  personalRooms.forEach(room => roomIds.add(String(room._id)));

  const orgMemberships = await OrganizationMember.find({
    user: userId,
    status: 'active'
  }).select('organization');

  const managedMemberships = await ApartmentMembership.find({
    user: userId,
    status: 'active',
    role: { $in: ['owner', 'manager', 'viewer'] }
  }).select('apartment');

  const apartmentIds = managedMemberships.map(membership => membership.apartment);
  if (orgMemberships.length > 0) {
    const orgApartments = await Apartment.find({
      organization: { $in: orgMemberships.map(membership => membership.organization) }
    }).select('_id');
    apartmentIds.push(...orgApartments.map(apartment => apartment._id));
  }

  if (apartmentIds.length > 0) {
    const scopedRooms = await Room.find({
      apartment: { $in: apartmentIds }
    }).select('_id');
    scopedRooms.forEach(room => roomIds.add(String(room._id)));
  }

  if (roomIds.size === 0) return [];
  return Room.find({ _id: { $in: Array.from(roomIds) } });
}

/**
 * Resolve all devices a user can read, including portfolio/unit-wide devices
 * and individually assigned personal devices.
 */
async function getUserDevices(user) {
  const userId = user._id;
  const deviceOr = [{ users: userId }, { creator: userId }];

  // Portfolio staff and unit owners/managers/viewers can see every device in
  // their scope. A personal room member is deliberately NOT widened to all
  // devices in the room; they still need an explicit device assignment.
  const orgMemberships = await OrganizationMember.find({
    user: userId,
    status: 'active'
  }).select('organization');

  const managedMemberships = await ApartmentMembership.find({
    user: userId,
    status: 'active',
    role: { $in: ['owner', 'manager', 'viewer'] }
  }).select('apartment');

  const apartmentIds = managedMemberships.map(membership => membership.apartment);
  if (orgMemberships.length > 0) {
    const orgApartments = await Apartment.find({
      organization: { $in: orgMemberships.map(membership => membership.organization) }
    }).select('_id');
    apartmentIds.push(...orgApartments.map(apartment => apartment._id));
  }

  if (apartmentIds.length > 0) {
    const scopedRooms = await Room.find({
      apartment: { $in: apartmentIds }
    }).select('_id');
    if (scopedRooms.length > 0) {
      deviceOr.push({ room: { $in: scopedRooms.map(room => room._id) } });
    }
  }

  return Device.find({ $or: deviceOr });
}

/**
 * Joins a user socket to rooms for all rooms they have access to.
 */
async function joinUserRooms(io, socket) {
  try {
    const rooms = await getUserRooms(socket.user);
    rooms.forEach(room => socket.join(`room:${room._id}`));
    logger.info(`User ${socket.user.name} joined ${rooms.length} room channels`);
    return rooms;
  } catch (error) {
    logger.error('Error joining room channels:', error);
    return [];
  }
}

/**
 * Send the current ESP status for every room the socket belongs to.
 */
function emitRoomEspStatuses(socket, rooms = []) {
  rooms.forEach((room) => {
    socket.emit('room-esp-status-updated', {
      roomId: room._id,
      espConnected: Boolean(room.esp_component_connected),
      timestamp: new Date()
    });
  });
}

/**
 * Async room access used by socket handlers.
 */
async function checkRoomAccess(room, user) {
  const roomDoc = room && room._id ? room : await Room.findById(room);
  if (!roomDoc) return false;
  const access = await accessService.resolveRoomAccess(user, roomDoc);
  return Boolean(access);
}

module.exports = {
  getUserRooms,
  getUserDevices,
  joinUserRooms,
  emitRoomEspStatuses,
  checkRoomAccess
};
