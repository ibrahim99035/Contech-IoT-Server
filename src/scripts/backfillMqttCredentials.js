/**
 * Backfill and reconcile per-board MQTT dynsec clients for existing rooms.
 *
 * Idempotent by design: each room's broker state is read back and compared
 * with the desired role ACLs/client binding. Rooms whose stored fingerprint is
 * valid are left untouched; drifted or missing broker state is repaired by
 * provisioning a new client with a fresh password, which is discarded. The room
 * is then `pending_reconfiguration` until the creator rotates credentials and
 * receives a usable password through the app.
 *
 * There is no shared-account fallback: a room that cannot be provisioned is
 * marked `failed` and reported.
 *
 * Usage: npm run backfill:mqtt-credentials
 */

'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Room = require('../models/Room');
const mqttProvisioning = require('../services/mqttProvisioning');

async function run() {
  await connectDB();

  const rooms = await Room.find({}).select(
    '_id esp_id mqttUsername mqttCredentialVersion mqttProvisioningStatus mqttProvisioningError mqttAclFingerprint'
  );

  console.log(`[backfillMqttCredentials] reconciling ${rooms.length} room(s)`);

  let succeeded = 0;
  let skipped = 0;
  let failed = 0;

  for (const room of rooms) {
    const roomId = room._id.toString();
    const espId = room.esp_id || `esp_${roomId}`;
    const username = room.mqttUsername || mqttProvisioning.mqttUsernameForRoom(roomId);
    const desiredFingerprint = mqttProvisioning.boardAclFingerprint(roomId, espId);

    try {
      const verification = await mqttProvisioning.verifyBoardProvisioning({ roomId, espId });

      if (verification.valid) {
        let changed = false;
        if (room.mqttUsername !== username) {
          room.mqttUsername = username;
          changed = true;
        }
        if (room.mqttAclFingerprint !== verification.fingerprint) {
          room.mqttAclFingerprint = verification.fingerprint;
          changed = true;
        }
        if (room.mqttProvisioningStatus === 'failed' || room.mqttProvisioningStatus === 'disabled') {
          // The broker already has a verified client, but the room has not
          // completed a rotation to receive a usable password.
          room.mqttProvisioningStatus = 'pending_reconfiguration';
          changed = true;
        }
        if (changed) {
          room.mqttProvisioningError = undefined;
          await room.save();
        }
        skipped += 1;
        console.log(`[backfillMqttCredentials] verified ${roomId} (${username})`);
        continue;
      }

      const password = mqttProvisioning.generateMqttPassword();
      const provisioned = await mqttProvisioning.provisionBoard({
        roomId,
        espId,
        username,
        password
      });

      room.mqttUsername = username;
      room.mqttCredentialVersion = (room.mqttCredentialVersion || 0) + 1;
      room.mqttProvisioningStatus = 'pending_reconfiguration';
      room.mqttProvisionedAt = new Date();
      room.mqttProvisioningError = undefined;
      room.mqttAclFingerprint = (provisioned && provisioned.fingerprint) || desiredFingerprint;
      await room.save();

      succeeded += 1;
      console.log(`[backfillMqttCredentials] provisioned ${roomId} as ${username}`);
    } catch (error) {
      failed += 1;
      room.mqttUsername = username;
      room.mqttProvisioningStatus = 'failed';
      room.mqttProvisioningError = String(error.message || error).slice(0, 500);
      room.mqttAclFingerprint = undefined;
      try {
        await room.save();
      } catch (saveError) {
        console.error(`[backfillMqttCredentials] could not record failure for ${roomId}: ${saveError.message}`);
      }
      console.error(`[backfillMqttCredentials] failed for ${roomId}: ${error.message}`);
    }
  }

  console.log(
    `[backfillMqttCredentials] done: ${succeeded} provisioned, ${skipped} verified, ${failed} failed`
  );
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
