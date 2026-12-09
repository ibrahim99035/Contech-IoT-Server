/**
 * Idempotent backfill for ApartmentMembership.
 *
 * Existing apartments stay personal; this script does NOT create organizations
 * and does NOT touch room/device credentials. It records the creator as the
 * unit owner and existing members as residents so the new access layer can
 * reason about legacy data immediately.
 *
 * Run: npm run backfill:org-memberships
 */
require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Apartment = require('../models/Apartment');
const ApartmentMembership = require('../models/ApartmentMembership');
const logger = require('../config/logger');

async function backfill() {
  let apartments = 0;
  let membershipsCreated = 0;
  let membershipsUpdated = 0;

  const cursor = Apartment.find({}).select('creator members').cursor();

  for await (const apartment of cursor) {
    apartments += 1;
    const creatorId = apartment.creator;
    const memberIds = [...new Set((apartment.members || []).map(id => String(id)))];

    const creatorResult = await ApartmentMembership.updateOne(
      { apartment: apartment._id, user: creatorId },
      {
        $setOnInsert: {
          apartment: apartment._id,
          user: creatorId,
          role: 'owner',
          status: 'active',
          source: 'creator',
          joinedAt: apartment.createdAt || new Date()
        }
      },
      { upsert: true }
    );
    if (creatorResult.upsertedCount) membershipsCreated += 1;
    else if (creatorResult.modifiedCount) membershipsUpdated += 1;

    for (const memberId of memberIds) {
      if (memberId === String(creatorId)) continue;
      const result = await ApartmentMembership.updateOne(
        { apartment: apartment._id, user: memberId },
        {
          $setOnInsert: {
            apartment: apartment._id,
            user: memberId,
            role: 'resident',
            status: 'active',
            source: 'legacy',
            joinedAt: apartment.createdAt || new Date()
          }
        },
        { upsert: true }
      );
      if (result.upsertedCount) membershipsCreated += 1;
      else if (result.modifiedCount) membershipsUpdated += 1;
    }
  }

  logger.info('Apartment membership backfill complete', {
    apartments,
    membershipsCreated,
    membershipsUpdated
  });
}

async function main() {
  try {
    await connectDB();
    await backfill();
    await mongoose.connection.close();
    process.exit(0);
  } catch (error) {
    logger.error('Apartment membership backfill failed', { error: error.message, stack: error.stack });
    try {
      await mongoose.connection.close();
    } catch {
      // ignore close errors on the failure path
    }
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = backfill;
