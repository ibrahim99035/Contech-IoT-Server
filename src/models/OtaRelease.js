/**
 * OTA release metadata.
 *
 * The authoritative manifest bytes and firmware image are stored on disk in the
 * persistent OTA releases volume; this collection records the validated
 * metadata used for selection and administration. A release is uniquely
 * identified by (hardware revision, slot, packed version).
 *
 * @module models/OtaRelease
 */

'use strict';

const mongoose = require('mongoose');

const otaReleaseSchema = new mongoose.Schema({
  hw_rev: {
    type: Number,
    required: true
  },
  // 0 = slot A, 1 = slot B
  slot: {
    type: Number,
    enum: [0, 1],
    required: true
  },
  version_packed: {
    type: Number,
    required: true
  },
  version: {
    type: String,
    required: true
  },
  size: {
    type: Number,
    required: true
  },
  sha256: {
    type: String,
    required: true,
    match: /^[0-9a-f]{64}$/
  },
  // Unsigned 32-bit key id, stored in little-endian form on the wire.
  key_id: {
    type: Number,
    required: true
  },
  flags: {
    type: Number,
    default: 0
  },
  name: {
    type: String,
    default: null
  },
  storage_key: {
    type: String,
    required: true
  },
  manifest_sha256: {
    type: String,
    required: true,
    match: /^[0-9a-f]{64}$/
  },
  uploaded_by: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  },
  manifest_replaced_at: {
    type: Date,
    default: null
  },
  manifest_replaced_by: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
}, { timestamps: true });

otaReleaseSchema.index(
  { hw_rev: 1, slot: 1, version_packed: 1 },
  { unique: true }
);
otaReleaseSchema.index({ hw_rev: 1, slot: 1, version_packed: -1 });

module.exports = mongoose.model('OtaRelease', otaReleaseSchema);
