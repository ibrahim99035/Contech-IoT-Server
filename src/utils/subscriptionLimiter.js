const { Subscription } = require('../models/subscriptionSystemModels');
const SubscriptionLimits = require('../models/SubscriptionLimits');
const Apartment = require('../models/Apartment');
const ApartmentMembership = require('../models/ApartmentMembership');
const Invitation = require('../models/Invitation');
const OrganizationMember = require('../models/OrganizationMember');
const Room = require('../models/Room');
const Device = require('../models/Device');
const Task = require('../models/Task');

/**
 * Create an Error carrying the HTTP status the API should surface.
 * These are business-rule failures (missing parent record, no subscription,
 * unknown plan) - not internal faults - so a catch-all must not report them
 * as "Server Error".
 * @param {string} message
 * @param {number} statusCode
 * @returns {Error}
 */
function businessError(message, statusCode) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.expected = true;
  err.isOperational = true;
  err.code = 'LIMIT_ERROR';
  return err;
}

function accountKey(account) {
  return `${account.type}:${account.id}`;
}

class SubscriptionLimiter {
  constructor() {
    this.cache = new Map();
    this.cacheTimeout = 5 * 60 * 1000; // 5 minutes
  }

  /**
   * Get subscription limits for a personal (user) billing account.
   */
  async getUserLimits(userId) {
    return this.getBillingAccountLimits({ type: 'user', id: userId });
  }

  /**
   * Resolve the billing account that pays for a resource. Organization-backed
   * units use the organization's plan; personal units use their creator's plan.
   */
  billingAccountForApartment(apartment) {
    if (!apartment) return null;
    return apartment.organization
      ? { type: 'organization', id: apartment.organization }
      : { type: 'user', id: apartment.creator };
  }

  async getBillingAccountLimits(account) {
    if (!account || !account.id) throw businessError('Billing account is required', 400);

    const query = account.type === 'organization'
      ? { organization: account.id, status: 'active' }
      : { user: account.id, status: 'active' };

    const subscription = await Subscription.findOne(query).populate('subscriptionPlan');

    if (!subscription) {
      // Personal accounts historically fall back to Free when no active
      // subscription exists. Organization billing must be explicit: silently
      // falling back to Free would let a portfolio bypass its plan.
      if (account.type === 'organization') {
        throw businessError('No active organization subscription found', 403);
      }
      return this.getPlanLimits('free');
    }

    const planName = subscription.subscriptionPlan
      ? subscription.subscriptionPlan.name.toLowerCase()
      : 'free';
    return this.getPlanLimits(planName);
  }

  /**
   * Get limits for a specific plan.
   */
  async getPlanLimits(planName) {
    const cacheKey = `limits_${planName}`;
    const cached = this.cache.get(cacheKey);

    if (cached && Date.now() - cached.timestamp < this.cacheTimeout) {
      return cached.limits;
    }

    const limits = await SubscriptionLimits.findOne({
      planName: planName.toLowerCase(),
      isActive: true
    });

    if (!limits) {
      throw businessError(`No limits found for plan: ${planName}`, 403);
    }

    this.cache.set(cacheKey, {
      limits: limits.limits,
      timestamp: Date.now()
    });

    return limits.limits;
  }

  /**
   * Check if a user or organization can create another apartment/unit.
   */
  async canCreateApartment(userId, organizationId = null) {
    const billingAccount = organizationId
      ? { type: 'organization', id: organizationId }
      : { type: 'user', id: userId };

    const limits = await this.getBillingAccountLimits(billingAccount);

    const ownedApartments = await Apartment.countDocuments(
      organizationId ? { organization: organizationId } : { creator: userId }
    );

    const memberships = organizationId
      ? 0
      : await Apartment.countDocuments({
        members: userId,
        creator: { $ne: userId }
      });

    return {
      canCreate: ownedApartments < limits.apartments.owned,
      current: {
        owned: ownedApartments,
        memberships
      },
      limits: limits.apartments,
      billingAccount,
      message: ownedApartments < limits.apartments.owned
        ? 'Can create apartment'
        : `Apartment limit reached (${limits.apartments.owned})`
    };
  }

  /**
   * Check if a room can be created in an apartment. The apartment's billing
   * account is authoritative, not the caller's personal subscription.
   */
  async canCreateRoom(userId, apartmentId) {
    const apartment = await Apartment.findById(apartmentId).populate('rooms');
    if (!apartment) throw businessError('Apartment not found', 404);

    const billingAccount = this.billingAccountForApartment(apartment);
    const limits = await this.getBillingAccountLimits(billingAccount);
    const currentRooms = apartment.rooms.length;

    return {
      canCreate: currentRooms < limits.rooms.perApartment,
      current: currentRooms,
      limit: limits.rooms.perApartment,
      billingAccount,
      message: currentRooms < limits.rooms.perApartment
        ? 'Can create room'
        : `Room limit reached (${limits.rooms.perApartment} per apartment)`
    };
  }

  /**
   * Check if a device can be created in a room. Resolve the parent apartment's
   * billing account so a portfolio manager is checked against the org plan.
   */
  async canCreateDevice(userId, roomId) {
    const room = await Room.findById(roomId).populate('devices');
    if (!room) throw businessError('Room not found', 404);

    const apartment = await Apartment.findById(room.apartment).select('creator organization');
    if (!apartment) throw businessError('Apartment not found', 404);

    const billingAccount = this.billingAccountForApartment(apartment);
    const limits = await this.getBillingAccountLimits(billingAccount);
    const currentDevices = room.devices.length;

    return {
      canCreate: currentDevices < limits.devices.perRoom,
      current: currentDevices,
      limit: limits.devices.perRoom,
      billingAccount,
      message: currentDevices < limits.devices.perRoom
        ? 'Can create device'
        : `Device limit reached (${limits.devices.perRoom} per room)`
    };
  }

  /**
   * Check if a task can be created for a device.
   */
  async canCreateTask(userId, deviceId) {
    const device = await Device.findById(deviceId).select('room');
    if (!device) throw businessError('Device not found', 404);

    const room = await Room.findById(device.room).select('apartment');
    if (!room) throw businessError('Room not found', 404);

    const apartment = await Apartment.findById(room.apartment).select('creator organization');
    if (!apartment) throw businessError('Apartment not found', 404);

    const billingAccount = this.billingAccountForApartment(apartment);
    const limits = await this.getBillingAccountLimits(billingAccount);

    const deviceTasks = await Task.countDocuments({
      device: deviceId,
      status: { $in: ['active', 'scheduled'] }
    });

    const totalUserTasks = await Task.countDocuments({
      creator: userId,
      status: { $in: ['active', 'scheduled'] }
    });

    const canCreateByDevice = deviceTasks < limits.tasks.perDevice;
    const canCreateByTotal = totalUserTasks < limits.tasks.totalPerUser;

    return {
      canCreate: canCreateByDevice && canCreateByTotal,
      current: {
        deviceTasks,
        totalUserTasks
      },
      limits: limits.tasks,
      billingAccount,
      message: !canCreateByDevice
        ? `Task limit per device reached (${limits.tasks.perDevice})`
        : !canCreateByTotal
          ? `Total task limit reached (${limits.tasks.totalPerUser})`
          : 'Can create task'
    };
  }

  /**
   * Count unit members whose roles consume the resident allowance. Staff
   * memberships (manager/viewer) do not count against a household's limit.
   */
  async countResidentSlots(apartmentId) {
    const apartment = await Apartment.findById(apartmentId).select('members organization');
    if (!apartment) return 0;

    const activeMemberships = await ApartmentMembership.countDocuments({
      apartment: apartmentId,
      status: 'active',
      role: { $in: ['owner', 'resident'] }
    });

    // Organization units count resident/owner memberships only; the creating
    // manager is staff and must not consume a resident slot.
    if (apartment.organization) return activeMemberships;

    // Personal units may still have legacy members that are not backfilled.
    // Take the larger count so the limit can never be under-enforced.
    return Math.max(activeMemberships, apartment.members.length);
  }

  /**
   * Check if the creator/manager can add more residents to an apartment.
   * Pending resident invitations are counted so a landlord cannot over-invite.
   */
  async canAddResident(apartmentId, newResidentsCount = 1) {
    const apartment = await Apartment.findById(apartmentId).select('creator organization');
    if (!apartment) throw businessError('Apartment not found', 404);

    const billingAccount = this.billingAccountForApartment(apartment);
    const limits = await this.getBillingAccountLimits(billingAccount);

    const currentMembers = await this.countResidentSlots(apartmentId);
    const pendingInvites = await Invitation.countDocuments({
      apartment: apartmentId,
      kind: 'apartment',
      role: 'resident',
      status: 'pending',
      expiresAt: { $gt: new Date() }
    });

    const projected = currentMembers + pendingInvites + (newResidentsCount || 0);
    // Older seeded rows can lack `members`; treat that as unlimited rather than
    // throwing a TypeError on every resident add.
    const maxMembers = limits.members?.perApartment ?? null;
    const withinLimit = maxMembers === null || projected <= maxMembers;

    return {
      canAssign: withinLimit,
      current: currentMembers,
      pendingInvites,
      limit: maxMembers,
      projected,
      billingAccount,
      message: withinLimit
        ? 'Can assign members'
        : `Member limit reached (${maxMembers} per apartment)`
    };
  }

  /**
   * Backwards-compatible wrapper used by the old assignMembers controller.
   */
  async canAssignMember(userId, apartmentId, newMembersCount) {
    return this.canAddResident(apartmentId, newMembersCount);
  }

  /**
   * Organization staff seats are not plan-gated in v1. Kept as a service
   * method so seat limits can be added without changing controllers.
   */
  async canAddOrganizationMember() {
    return { canAdd: true, message: 'Can add organization member' };
  }

  /**
   * Usage for a landlord portfolio, used by the dashboard and limit responses.
   */
  async getOrganizationUsage(organizationId) {
    const billingAccount = { type: 'organization', id: organizationId };
    const limits = await this.getBillingAccountLimits(billingAccount);

    const apartments = await Apartment.find({ organization: organizationId }).select('_id name').lean();
    const apartmentIds = apartments.map(apartment => apartment._id);

    const rooms = await Room.find({ apartment: { $in: apartmentIds } }).select('_id apartment name').lean();
    const roomIds = rooms.map(room => room._id);

    const devices = await Device.find({ room: { $in: roomIds } }).select('_id room name isOnline').lean();
    const staff = await OrganizationMember.countDocuments({
      organization: organizationId,
      status: 'active'
    });

    const residentMemberships = await ApartmentMembership.countDocuments({
      apartment: { $in: apartmentIds },
      status: 'active',
      role: { $in: ['owner', 'resident'] }
    });

    const pendingResidentInvites = await Invitation.countDocuments({
      organization: organizationId,
      kind: 'apartment',
      status: 'pending',
      expiresAt: { $gt: new Date() }
    });

    return {
      usage: {
        apartments: apartments.length,
        rooms: rooms.length,
        devices: devices.length,
        onlineDevices: devices.filter(device => device.isOnline).length,
        residents: residentMemberships,
        pendingResidentInvites,
        staff
      },
      limits
    };
  }

  /**
   * Get personal usage across all apartments the user owns or belongs to.
   */
  async getUserUsage(userId) {
    const limits = await this.getUserLimits(userId);

    const ownedApartments = await Apartment.find({ creator: userId });
    const memberships = await Apartment.find({
      members: userId,
      creator: { $ne: userId }
    });

    const allApartmentIds = [...ownedApartments.map(a => a._id), ...memberships.map(a => a._id)];
    const rooms = await Room.find({ apartment: { $in: allApartmentIds } });

    const roomIds = rooms.map(r => r._id);
    const devices = await Device.find({ room: { $in: roomIds } });

    const tasks = await Task.find({
      creator: userId,
      status: { $in: ['active', 'scheduled'] }
    });

    return {
      usage: {
        apartments: {
          owned: ownedApartments.length,
          memberships: memberships.length
        },
        rooms: {
          total: rooms.length,
          byApartment: ownedApartments.map(apt => ({
            apartmentId: apt._id,
            apartmentName: apt.name,
            roomCount: rooms.filter(r => r.apartment.toString() === apt._id.toString()).length
          }))
        },
        devices: {
          total: devices.length,
          byRoom: rooms.map(room => ({
            roomId: room._id,
            roomName: room.name,
            deviceCount: devices.filter(d => d.room.toString() === room._id.toString()).length
          }))
        },
        tasks: {
          total: tasks.length,
          byDevice: devices.map(device => ({
            deviceId: device._id,
            deviceName: device.name,
            taskCount: tasks.filter(t => t.device.toString() === device._id.toString()).length
          }))
        }
      },
      limits
    };
  }

  clearCache() {
    this.cache.clear();
  }
}

module.exports = new SubscriptionLimiter();
module.exports.businessError = businessError;
module.exports.accountKey = accountKey;
