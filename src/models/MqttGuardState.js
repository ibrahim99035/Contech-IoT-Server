/**
 * Persistent application-layer shared-account guard state.
 *
 * The guard is defence in depth: the broker still decides which credential
 * can publish where. This record keeps the refusal counter and the time of the
 * most recent refusal observable in the admin dashboard instead of living only
 * in a log line.
 *
 * @module models/MqttGuardState
 */

'use strict';

const mongoose = require('mongoose');

const mqttGuardStateSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true,
    default: 'default'
  },
  sharedAccountRefusedTotal: {
    type: Number,
    default: 0
  },
  lastSharedUseAt: {
    type: Date,
    default: null
  },
  lastRefusedRoomId: {
    type: String,
    default: null
  }
}, { timestamps: true });

module.exports = mongoose.model('MqttGuardState', mqttGuardStateSchema);
