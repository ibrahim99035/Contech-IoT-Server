/**
 * Backfill stable offline identifiers for existing rooms.
 *
 * Safe to run repeatedly. Rooms that already have an offlineId are skipped and
 * existing values are never overwritten.
 *
 * Usage: npm run backfill:room-offline-ids
 */

'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Room = require('../models/Room');
const { generateOfflineId } = require('../utils/roomOfflineId');

async function run() {
  await connectDB();

  const rooms = await Room.find({
    $or: [
      { offlineId: { $exists: false } },
      { offlineId: null },
      { offlineId: '' }
    ]
  }).select('_id');

  console.log(`[backfillRoomOfflineIds] ${rooms.length} room(s) need an offlineId`);

  let updated = 0;
  let failed = 0;

  for (const room of rooms) {
    try {
      const result = await Room.updateOne(
        {
          _id: room._id,
          $or: [
            { offlineId: { $exists: false } },
            { offlineId: null },
            { offlineId: '' }
          ]
        },
        { $set: { offlineId: generateOfflineId() } }
      );
      if (result.modifiedCount) {
        updated += 1;
        console.log(`[backfillRoomOfflineIds] assigned offlineId to ${room._id}`);
      }
    } catch (error) {
      failed += 1;
      console.error(`[backfillRoomOfflineIds] failed for ${room._id}: ${error.message}`);
    }
  }

  console.log(`[backfillRoomOfflineIds] done: ${updated} updated, ${failed} failed`);
  return failed;
}

run()
  .then(async (failed) => {
    await mongoose.disconnect();
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (error) => {
    console.error('[backfillRoomOfflineIds] fatal:', error.message);
    await mongoose.disconnect();
    process.exit(1);
  });
