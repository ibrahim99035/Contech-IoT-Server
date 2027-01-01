/**
 * Per-room OTA rollback target.
 *
 * Normally a board receives the newest retained release for its hardware
 * revision and slot. An administrator can pin one older retained release for
 * a specific room without changing what every other room receives.
 *
 * The manifest is never modified here. The board only accepts a downgrade when
 * the pinned release's signed manifest already carries the allow-downgrade flag.
 *
 * @module models/OtaRollbackTarget
 */

'use strict';

const mongoose = require('mongoose');

const otaRollbackTargetSchema = new mongoose.Schema({
  roomId: {
    type: String,
    required: true,
    unique: true
  },
  releaseId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'OtaRelease',
    required: true
  },
  hw_rev: {
    type: Number,
    required: true
  },
  slot: {
    type: Number,
    enum: [0, 1],
    required: true
  },
  version_packed: {
    type: Number,
    required: true
  },
  setBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null
  }
}, { timestamps: true });

module.exports = mongoose.model('OtaRollbackTarget', otaRollbackTargetSchema);
