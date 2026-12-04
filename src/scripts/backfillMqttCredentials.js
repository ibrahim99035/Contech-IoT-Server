/**
 * Backfill per-board MQTT dynsec clients for existing rooms.
 *
 * This is intentionally a metadata/backfill operation: it creates the broker
 * client and role, stores the username and version, and marks the room
 * `pending_reconfiguration`. The generated password is discarded, so a board
 * cannot use it until the app calls the creator-only rotate endpoint and
 * receives a fresh password. Existing boards keep using the shared account in
 * the meantime.
 *
 * Safe to run repeatedly. Rooms already marked `ready` are skipped.
 *
 * Usage: npm run backfill:mqtt-credentials
 */

'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Room = require('../models/Room');
const {
  generateMqttPassword,
  mqttUsernameForRoom,
  provisionBoard
} = require('../services/mqttProvisioning');

async function run() {
  await connectDB();

  const rooms = await Room.find({
    $or: [
      { mqttProvisioningStatus: { $ne: 'ready' } },
      { mqttUsername: { $exists: false } },
      { mqttUsername: null }
    ]
  }).select('_id esp_id mqttUsername mqttCredentialVersion mqttProvisioningStatus');

  console.log(`[backfillMqttCredentials] ${rooms.length} room(s) need provisioning`);

  let succeeded = 0;
  let failed = 0;

  for (const room of rooms) {
    const roomId = room._id.toString();
    const username = room.mqttUsername || mqttUsernameForRoom(roomId);
    const espId = room.esp_id || `esp_${roomId}`;
    const password = generateMqttPassword();

    try {
      await provisionBoard({ roomId, espId, username, password });

      room.mqttUsername = username;
      room.mqttCredentialVersion = (room.mqttCredentialVersion || 0) + 1;
      room.mqttProvisioningStatus = 'pending_reconfiguration';
      room.mqttProvisionedAt = new Date();
      room.mqttProvisioningError = undefined;
      await room.save();

      succeeded += 1;
      console.log(`[backfillMqttCredentials] provisioned ${roomId} as ${username}`);
    } catch (error) {
      failed += 1;
      room.mqttUsername = username;
      room.mqttProvisioningStatus = 'failed';
      room.mqttProvisioningError = String(error.message || error).slice(0, 500);
      try {
        await room.save();
      } catch (saveError) {
        console.error(`[backfillMqttCredentials] could not record failure for ${roomId}: ${saveError.message}`);
      }
      console.error(`[backfillMqttCredentials] failed for ${roomId}: ${error.message}`);
    }
  }

  console.log(`[backfillMqttCredentials] done: ${succeeded} succeeded, ${failed} failed`);
  return failed;
}

run()
  .then(async (failed) => {
    await mongoose.disconnect();
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (error) => {
    console.error('[backfillMqttCredentials] fatal:', error.message);
    await mongoose.disconnect();
    process.exit(1);
  });
