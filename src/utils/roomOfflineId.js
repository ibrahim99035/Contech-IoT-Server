/**
 * Stable per-room identifier for offline mobile-to-board provisioning.
 *
 * Unlike the room secret and MQTT password, this value is not an authentication
 * credential and must be retrievable again later. The server owns it, stores it
 * in plaintext, and never rotates it for the room's lifetime.
 */

'use strict';

const crypto = require('crypto');

function generateOfflineId() {
  // 24 random bytes encode to exactly 32 base64url characters, matching the
  // room-secret length so firmware can reuse the same NVS buffer size.
  return crypto.randomBytes(24).toString('base64url');
}

module.exports = { generateOfflineId };
