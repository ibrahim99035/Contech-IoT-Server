/**
 * Rewrap stored local-key envelopes to the active encryption key.
 *
 * Dry-run by default. With --apply, each room envelope is decrypted and
 * re-encrypted to LOCAL_KEY_ENC_ACTIVE_KEY_ID. The local key plaintext and
 * localKeyVersion are unchanged, so clients do not need to update `lk`.
 *
 * Usage:
 *   npm run local-key:rekey -- [--from <keyId>] [--apply]
 */

'use strict';

require('dotenv').config();

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Room = require('../models/Room');
const {
  readLocalKeyConfig,
  decryptLocalKey,
  encryptLocalKey
} = require('../utils/localKey');

function parseFromKeyId() {
  const index = process.argv.indexOf('--from');
  if (index === -1) return null;
  const raw = process.argv[index + 1];
  if (!raw || !/^\d+$/.test(raw)) throw new Error('--from requires a numeric key ID');
  const id = Number(raw);
  if (!Number.isInteger(id) || id < 1 || id > 255) throw new Error('--from key ID must be 1-255');
  return id;
}

function envelopeKeyId(envelope) {
  const raw = Buffer.from(envelope, 'base64');
  return raw.length > 0 ? raw[0] : null;
}

async function main() {
  const config = readLocalKeyConfig();
  if (!config.enabled) throw new Error('LOCAL_KEY_ENABLED must be true');
  if (!config.readable) throw new Error('LOCAL_KEY_ENC_KEYS has no usable keys');
  if (!config.writable) throw new Error('LOCAL_KEY_ENC_ACTIVE_KEY_ID is missing or not in LOCAL_KEY_ENC_KEYS');

  const fromKeyId = parseFromKeyId();
  if (fromKeyId !== null && fromKeyId === config.activeKeyId) {
    throw new Error('--from must differ from LOCAL_KEY_ENC_ACTIVE_KEY_ID');
  }
  if (fromKeyId !== null && !config.keys.has(fromKeyId)) {
    throw new Error(`LOCAL_KEY_ENC_KEYS does not contain key ID ${fromKeyId}`);
  }

  const apply = process.argv.includes('--apply');
  await connectDB();

  const rooms = await Room.find({ localKey: { $type: 'string' } })
    .select('_id localKey localKeyDeviceId')
    .lean();

  const before = {};
  let candidates = 0;
  let updated = 0;
  let skipped = 0;
  let failed = 0;

  for (const room of rooms) {
    const currentKeyId = envelopeKeyId(room.localKey);
    before[currentKeyId] = (before[currentKeyId] || 0) + 1;

    if (currentKeyId === config.activeKeyId || (fromKeyId !== null && currentKeyId !== fromKeyId)) {
      skipped += 1;
      continue;
    }
    if (!room.localKeyDeviceId) {
      failed += 1;
      console.error(`[local-key-rekey] room ${room._id}: missing localKeyDeviceId`);
      continue;
    }

    try {
      const lk = decryptLocalKey({
        envelope: room.localKey,
        roomId: String(room._id),
        deviceId: room.localKeyDeviceId
      });
      if (!apply) {
        candidates += 1;
        continue;
      }
      const nextEnvelope = encryptLocalKey({
        lk,
        roomId: String(room._id),
        deviceId: room.localKeyDeviceId
      });
      const result = await Room.updateOne(
        { _id: room._id, localKey: room.localKey },
        { $set: { localKey: nextEnvelope } }
      );
      if (result.modifiedCount !== 1) {
        failed += 1;
        console.error(`[local-key-rekey] room ${room._id}: envelope changed concurrently; not updated`);
        continue;
      }
      updated += 1;
    } catch (error) {
      failed += 1;
      console.error(`[local-key-rekey] room ${room._id}: ${error.code || error.message}`);
    }
  }

  console.log(`[local-key-rekey] active key ID: ${config.activeKeyId}`);
  console.log(`[local-key-rekey] envelopes by current key ID: ${JSON.stringify(before)}`);
  console.log(`[local-key-rekey] mode: ${apply ? 'apply' : 'dry-run'}; candidates=${candidates}; updated=${updated}; skipped=${skipped}; failed=${failed}`);
  if (!apply && candidates > 0) {
    console.log('[local-key-rekey] rerun with --apply to rewrap candidate envelopes');
  }
  if (failed > 0) process.exitCode = 1;
}

main()
  .catch((error) => {
    console.error(`[local-key-rekey] fatal: ${error.message}`);
    process.exitCode = 1;
  })
  .finally(async () => {
    await mongoose.disconnect().catch(() => {});
  });
