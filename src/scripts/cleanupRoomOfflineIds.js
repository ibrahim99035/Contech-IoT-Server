/**
 * One-time cleanup for the retired offlineId contract.
 *
 * Removes the retired field from rooms and drops the old unique index. Safe to
 * run repeatedly; a missing field or missing index is treated as success.
 *
 * Usage: npm run cleanup:room-offline-ids
 */

'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Room = require('../models/Room');

async function dropOfflineIdIndexes() {
  let indexes = [];
  try {
    indexes = await Room.collection.indexes();
  } catch (error) {
    if (error && /ns does not exist|NamespaceNotFound/i.test(error.message || '')) {
      return 0;
    }
    throw error;
  }

  let dropped = 0;
  for (const index of indexes) {
    const keys = Object.keys(index.key || {});
    if (keys.length === 1 && keys[0] === 'offlineId') {
      await Room.collection.dropIndex(index.name);
      dropped += 1;
      console.log(`[cleanupRoomOfflineIds] dropped index ${index.name}`);
    }
  }
  return dropped;
}

async function run() {
  await connectDB();

  const result = await Room.collection.updateMany(
    { offlineId: { $exists: true } },
    { $unset: { offlineId: '' } }
  );
  console.log(`[cleanupRoomOfflineIds] removed offlineId from ${result.modifiedCount} room(s)`);

  const dropped = await dropOfflineIdIndexes();
  console.log(`[cleanupRoomOfflineIds] done: ${result.modifiedCount} field(s) removed, ${dropped} index(es) dropped`);
  return result.modifiedCount + dropped;
}

run()
  .then(async () => {
    await mongoose.disconnect();
    process.exit(0);
  })
  .catch(async (error) => {
    console.error('[cleanupRoomOfflineIds] fatal:', error.message);
    await mongoose.disconnect();
    process.exit(1);
  });
