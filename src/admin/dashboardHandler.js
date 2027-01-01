/**
 * AdminJS dashboard data handler.
 *
 * Kept separate from the AdminJS wiring so it can be exercised directly and so
 * operational failures (failed per-board MQTT provisioning, shared-account
 * guard refusals) are always part of the dashboard payload instead of only
 * appearing in logs.
 */

'use strict';

const User = require('../models/User');
const Apartment = require('../models/Apartment');
const Room = require('../models/Room');
const Device = require('../models/Device');
const Task = require('../models/Task');
const Image = require('../models/Image');
const {
  Subscription,
  Payment,
  AdminActivityLog
} = require('../models/subscriptionSystemModels');
const { getSharedAccountGuardState } = require('../services/sharedAccountGuard');

async function dashboardHandler() {
  const [
    users,
    apartments,
    rooms,
    devices,
    onlineDevices,
    tasks,
    subscriptions,
    activeSubscriptions,
    payments,
    images,
    recentUsers,
    recentActivity,
    failedProvisioningRooms,
    sharedAccountGuard
  ] = await Promise.all([
    User.countDocuments(),
    Apartment.countDocuments(),
    Room.countDocuments(),
    Device.countDocuments(),
    Device.countDocuments({ isOnline: true }),
    Task.countDocuments(),
    Subscription.countDocuments(),
    Subscription.countDocuments({ status: 'active' }),
    Payment.countDocuments(),
    Image.countDocuments(),
    User.find().sort({ _id: -1 }).limit(5).select('name email role active').lean(),
    AdminActivityLog.find()
      .sort({ timestamp: -1 })
      .limit(5)
      .populate('admin', 'name email')
      .lean(),
    Room.find({ mqttProvisioningStatus: 'failed' })
      .sort({ updatedAt: -1 })
      .limit(50)
      .select('name apartment esp_id mqttUsername mqttProvisioningStatus mqttProvisioningError updatedAt createdAt')
      .populate('apartment', 'name')
      .lean(),
    getSharedAccountGuardState()
  ]);

  return {
    generatedAt: new Date().toISOString(),
    stats: {
      users,
      apartments,
      rooms,
      devices,
      onlineDevices,
      tasks,
      subscriptions,
      activeSubscriptions,
      payments,
      images,
      failedProvisioningRooms: failedProvisioningRooms.length,
      sharedAccountRefusedTotal: sharedAccountGuard.sharedAccountRefusedTotal
    },
    failedProvisioningRooms: failedProvisioningRooms.map((room) => ({
      _id: String(room._id),
      name: room.name || 'Unnamed room',
      apartment: room.apartment
        ? { _id: String(room.apartment._id || room.apartment), name: room.apartment.name || '' }
        : null,
      espId: room.esp_id || null,
      mqttUsername: room.mqttUsername || null,
      error: room.mqttProvisioningError || '',
      updatedAt: room.updatedAt || null
    })),
    sharedAccountGuard: {
      // Defence in depth, not broker isolation: the shared client must still
      // be disabled at the broker after cutover.
      sharedAccountRefusedTotal: sharedAccountGuard.sharedAccountRefusedTotal,
      lastSharedUseAt: sharedAccountGuard.lastSharedUseAt,
      lastRefusedRoomId: sharedAccountGuard.lastRefusedRoomId
    },
    recentUsers,
    recentActivity: recentActivity.map((entry) => ({
      _id: String(entry._id),
      action: entry.action,
      details: entry.details || '',
      timestamp: entry.timestamp,
      admin: entry.admin
        ? { name: entry.admin.name, email: entry.admin.email }
        : null
    })),
    system: {
      node: process.version,
      uptimeSeconds: Math.floor(process.uptime()),
      memoryMB: Math.round(process.memoryUsage().rss / 1024 / 1024),
      mongo: ['disconnected', 'connected', 'connecting', 'disconnecting'][User.db.readyState] || 'unknown'
    }
  };
}

module.exports = { dashboardHandler };
