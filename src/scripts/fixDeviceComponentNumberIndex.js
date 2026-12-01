/**
 * One-time (but idempotent) index migration for the Device collection.
 *
 * Device.componentNumber was declared as `unique: true`. Removing that flag
 * from the schema stops Mongoose from recreating the index on fresh databases,
 * but it does not drop the existing `componentNumber_1` unique index. Until
 * that index is dropped, duplicate component numbers still fail with:
 *
 *   E11000 duplicate key error collection: <db>.devices index: componentNumber_1
 *
 * Safe to run repeatedly; it is a no-op once the index is gone.
 *
 * Usage: npm run fix:device-component-index
 */

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Device = require('../models/Device');

const INDEX_NAME = 'componentNumber_1';

async function run() {
  await connectDB();

  const collection = mongoose.connection.collection(Device.collection.name);
  const existing = await collection.indexes();
  const current = existing.find((index) => index.name === INDEX_NAME);

  if (!current) {
    console.log('[fixDeviceComponentNumberIndex] no componentNumber index found; nothing to do');
    return;
  }

  if (!current.unique) {
    console.log('[fixDeviceComponentNumberIndex] componentNumber index is already non-unique; nothing to do');
    return;
  }

  console.log('[fixDeviceComponentNumberIndex] dropping unique componentNumber index');
  await collection.dropIndex(INDEX_NAME);

  const after = (await collection.indexes()).find((index) => index.name === INDEX_NAME);
  if (after) {
    throw new Error(`componentNumber index still exists after drop: ${JSON.stringify(after)}`);
  }
  console.log('[fixDeviceComponentNumberIndex] done; duplicate component numbers are now allowed');
}

run()
  .then(async () => {
    await mongoose.disconnect();
    process.exit(0);
  })
  .catch(async (err) => {
    console.error('[fixDeviceComponentNumberIndex] failed:', err.message);
    await mongoose.disconnect();
    process.exit(1);
  });
