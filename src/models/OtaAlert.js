/**
 * Persistent operational alerts for OTA storage/backup reconciliation.
 *
 * Alerts are keyed so periodic reconciliation updates one row per condition
 * instead of creating a new log line; active alerts are surfaced in the admin
 * OTA status payload rather than only in server logs.
 *
 * @module models/OtaAlert
 */

'use strict';

const mongoose = require('mongoose');

const otaAlertSchema = new mongoose.Schema({
  key: {
    type: String,
    required: true,
    unique: true
  },
  type: {
    type: String,
    required: true
  },
  active: {
    type: Boolean,
    default: true,
    index: true
  },
  message: {
    type: String,
    required: true
  },
  details: {
    type: mongoose.Schema.Types.Mixed,
    default: {}
  },
  detectedAt: {
    type: Date,
    default: Date.now
  },
  resolvedAt: {
    type: Date,
    default: null
  }
}, { timestamps: true });

module.exports = mongoose.model('OtaAlert', otaAlertSchema);
