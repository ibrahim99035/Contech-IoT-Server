/**
 * Server-generated room secret helpers.
 *
 * The feature is gated so the server can be deployed before the mobile app is
 * updated to send `boardConfig.pwd` to the board. When disabled, room creation
 * keeps the legacy client-supplied password behaviour.
 */

'use strict';

const crypto = require('crypto');

function isRoomSecretGenerationEnabled() {
  return String(process.env.ROOM_SECRET_GENERATION_ENABLED ?? 'false').toLowerCase() === 'true';
}

function generateRoomSecret() {
  // 24 random bytes encode to exactly 32 base64url characters. Keeping the
  // value at 32 characters avoids overflowing small firmware/NVS buffers that
  // were sized for the old client-supplied password.
  return crypto.randomBytes(24).toString('base64url');
}

module.exports = { isRoomSecretGenerationEnabled, generateRoomSecret };
