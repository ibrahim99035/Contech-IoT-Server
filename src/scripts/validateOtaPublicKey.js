/**
 * Validate OTA_MANIFEST_PUBLIC_KEY without printing key material.
 *
 * Called by scripts/provision-secrets.sh on every deploy so a malformed key is
 * caught before the stack is restarted. Prints the derived key id on success.
 * Exit status: 0 valid, 2 missing, 1 invalid.
 *
 * Usage:
 *   OTA_MANIFEST_PUBLIC_KEY=... node src/scripts/validateOtaPublicKey.js
 */

'use strict';

const { loadOtaPublicKey } = require('../services/otaProtocol');

try {
  const key = loadOtaPublicKey();
  if (!key) {
    console.error('OTA_MANIFEST_PUBLIC_KEY is not configured');
    process.exit(2);
  }
  console.log(key.keyIdHex);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
