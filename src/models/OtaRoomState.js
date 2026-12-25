/**
 * Durable per-room OTA runtime state.
 *
 * OTA transfer sessions, recent trigger cooldown state and board observations
 * must survive API container restarts/deployments. Each room has one document
 * containing the current session (without the full manifest/image buffers),
 * the latest trigger record and the latest diag/request observations.
 *
 * @module models/OtaRoomState
 */

'use strict';

const mongoose = require('mongoose');

const otaRoomStateSchema = new mongoose.Schema({
  roomId: {
    type: String,
    required: true,
    unique: true
  },
  session: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  recentTrigger: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  },
  observation: {
    type: mongoose.Schema.Types.Mixed,
    default: null
  }
}, { timestamps: true, minimize: false });

module.exports = mongoose.model('OtaRoomState', otaRoomStateSchema);
