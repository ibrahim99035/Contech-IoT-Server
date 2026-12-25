/**
 * Durable pending OTA trigger for an offline board.
 *
 * One pending trigger is kept per room and replayed once when that board next
 * sends a diag message. Pending triggers expire after OTA_PENDING_TRIGGER_TTL_MS
 * (default 24h); the expiresAt index lets MongoDB remove expired documents and
 * every read also filters/prunes expired entries so replay never waits for the
 * background TTL monitor.
 *
 * @module models/OtaPendingTrigger
 */

'use strict';

const mongoose = require('mongoose');

const otaPendingTriggerSchema = new mongoose.Schema({
  roomId: {
    type: String,
    required: true,
    unique: true
  },
  triggerId: {
    type: String,
    required: true
  },
  boardId: {
    type: String,
    required: true
  },
  createdAt: {
    type: Date,
    required: true
  },
  expiresAt: {
    type: Date,
    required: true
  },
  requestedBy: {
    type: String,
    default: null
  }
}, { timestamps: true });

otaPendingTriggerSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model('OtaPendingTrigger', otaPendingTriggerSchema);
