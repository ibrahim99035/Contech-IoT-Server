/**
 * Encrypted, board-bound local key helpers.
 *
 * The room's local key is supplied as 64 lowercase hex characters (32 bytes)
 * and stored encrypted with AES-256-GCM. The stored envelope is:
 *
 *   base64([encryptionKeyId:1][nonce:12][ciphertext:64][tag:16])
 *
 * The ciphertext is 64 bytes because the 64-character hex string is encrypted
 * as UTF-8. AAD binds the key to the server-owned room ID and the board
 * identity, so a copied envelope cannot be replayed for another room or board.
 * Configuration is read at call time so a disabled feature never crashes
 * module loading.
 */

'use strict';

const crypto = require('crypto');

const ALGORITHM = 'aes-256-gcm';
const NONCE_LENGTH = 12;
const TAG_LENGTH = 16;
const KEY_LENGTH = 32;
const CIPHERTEXT_LENGTH = 64;
const ENVELOPE_LENGTH = 1 + NONCE_LENGTH + CIPHERTEXT_LENGTH + TAG_LENGTH;
const LOCAL_KEY_PATTERN = /^[0-9a-f]{64}$/;
const AAD_PREFIX = 'local-key:v1';

function isLocalKeyEnabled() {
  return String(process.env.LOCAL_KEY_ENABLED || 'false').toLowerCase() === 'true';
}

function parseKeyMaterial(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  if (/^[A-Za-z0-9+/]{43}=?$/.test(trimmed)) {
    const decoded = Buffer.from(trimmed, 'base64');
    if (decoded.length === KEY_LENGTH) return decoded;
  }
  return null;
}

/**
 * Read and validate the current local-key configuration without throwing.
 *
 * Reads only need at least one usable key so an invalid active-key setting
 * cannot take existing decryptable keys offline. Writes additionally require
 * a valid active key ID present in the key map.
 *
 * @returns {{enabled:boolean, readable:boolean, writable:boolean, configured:boolean, errors:string[], keys:Map<number,Buffer>, activeKeyId:number|null}}
 */
function readLocalKeyConfig() {
  if (!isLocalKeyEnabled()) {
    return {
      enabled: false,
      readable: false,
      writable: false,
      configured: false,
      errors: [],
      keys: new Map(),
      activeKeyId: null
    };
  }

  const errors = [];
  const keys = new Map();
  const rawKeys = process.env.LOCAL_KEY_ENC_KEYS;
  let parsedKeys = null;

  if (!rawKeys) {
    errors.push('LOCAL_KEY_ENC_KEYS is required when LOCAL_KEY_ENABLED=true');
  } else {
    try {
      parsedKeys = JSON.parse(rawKeys);
    } catch {
      errors.push('LOCAL_KEY_ENC_KEYS must be valid JSON mapping key IDs to 32-byte keys');
    }
  }

  if (parsedKeys && (typeof parsedKeys !== 'object' || Array.isArray(parsedKeys))) {
    errors.push('LOCAL_KEY_ENC_KEYS must be a JSON object mapping key IDs to 32-byte keys');
    parsedKeys = null;
  }

  if (parsedKeys) {
    for (const [rawId, material] of Object.entries(parsedKeys)) {
      if (!/^\d+$/.test(rawId)) {
        errors.push(`LOCAL_KEY_ENC_KEYS contains an invalid key ID "${rawId}" (expected 1-255)`);
        continue;
      }
      const id = Number(rawId);
      if (!Number.isInteger(id) || id < 1 || id > 255) {
        errors.push(`LOCAL_KEY_ENC_KEYS key ID "${rawId}" must be between 1 and 255`);
        continue;
      }
      const key = parseKeyMaterial(material);
      if (!key) {
        errors.push(`LOCAL_KEY_ENC_KEYS["${rawId}"] must be 64 hex characters or 32-byte base64`);
        continue;
      }
      keys.set(id, key);
    }
  }

  let activeKeyId = null;
  const rawActiveId = process.env.LOCAL_KEY_ENC_ACTIVE_KEY_ID;
  if (!rawActiveId || !/^\d+$/.test(String(rawActiveId).trim())) {
    errors.push('LOCAL_KEY_ENC_ACTIVE_KEY_ID must be an integer key ID from LOCAL_KEY_ENC_KEYS');
  } else {
    activeKeyId = Number(String(rawActiveId).trim());
    if (!Number.isInteger(activeKeyId) || activeKeyId < 1 || activeKeyId > 255) {
      errors.push('LOCAL_KEY_ENC_ACTIVE_KEY_ID must be between 1 and 255');
      activeKeyId = null;
    } else if (parsedKeys && !keys.has(activeKeyId)) {
      errors.push(`LOCAL_KEY_ENC_ACTIVE_KEY_ID=${activeKeyId} is not present in LOCAL_KEY_ENC_KEYS`);
    }
  }

  if (keys.size === 0 && !errors.some((error) => error.startsWith('LOCAL_KEY_ENC_KEYS'))) {
    errors.push('LOCAL_KEY_ENC_KEYS must contain at least one encryption key');
  }

  const readable = keys.size > 0;
  const writable = readable &&
    activeKeyId !== null &&
    keys.has(activeKeyId);

  return {
    enabled: true,
    readable,
    writable,
    configured: readable && writable,
    errors,
    keys,
    activeKeyId: writable ? activeKeyId : null
  };
}

/**
 * Startup validation hook used by config/env.js.
 *
 * Returns configuration problems as diagnostic strings. The server treats
 * these as non-fatal warnings: a missing keyring leaves the local-key routes
 * degraded (503) instead of taking the whole API offline. An invalid active
 * key ID also keeps reads available and disables writes until corrected.
 */
function validateLocalKeyEnv() {
  const config = readLocalKeyConfig();
  if (!config.enabled) return [];
  return config.errors;
}

/**
 * Return readable key configuration or throw a 503-ready error.
 */
function assertLocalKeyReadable() {
  const config = readLocalKeyConfig();
  if (!config.enabled) {
    const error = new Error('Local key feature is not enabled.');
    error.code = 'LOCAL_KEY_DISABLED';
    error.statusCode = 503;
    throw error;
  }
  if (!config.readable) {
    const error = new Error('Local key encryption is not configured.');
    error.code = 'LOCAL_KEY_NOT_CONFIGURED';
    error.statusCode = 503;
    throw error;
  }
  return config;
}

/**
 * Return writable key configuration or throw a 503-ready error.
 */
function assertLocalKeyConfigured() {
  const config = assertLocalKeyReadable();
  if (!config.writable) {
    const error = new Error('Local key encryption is not configured.');
    error.code = 'LOCAL_KEY_NOT_CONFIGURED';
    error.statusCode = 503;
    throw error;
  }
  return config;
}

function isValidLocalKey(value) {
  return typeof value === 'string' && LOCAL_KEY_PATTERN.test(value);
}

function buildAad(roomId, deviceId) {
  return Buffer.from(`${AAD_PREFIX}:${String(roomId)}:${String(deviceId)}`, 'utf8');
}

function encryptLocalKey({ lk, roomId, deviceId }) {
  if (!isValidLocalKey(lk)) {
    const error = new Error('lk must be 64 lowercase hexadecimal characters.');
    error.code = 'INVALID_LOCAL_KEY';
    throw error;
  }
  if (!roomId || !deviceId) {
    const error = new Error('Room ID and device ID are required to encrypt a local key.');
    error.code = 'INVALID_LOCAL_KEY_BINDING';
    throw error;
  }

  const config = assertLocalKeyConfigured();
  const key = config.keys.get(config.activeKeyId);
  const nonce = crypto.randomBytes(NONCE_LENGTH);
  const cipher = crypto.createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_LENGTH });
  cipher.setAAD(buildAad(roomId, deviceId));
  const ciphertext = Buffer.concat([cipher.update(lk, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.concat([
    Buffer.from([config.activeKeyId]),
    nonce,
    ciphertext,
    tag
  ]).toString('base64');
}

function decryptLocalKey({ envelope, roomId, deviceId }) {
  if (typeof envelope !== 'string' || !envelope) {
    const error = new Error('Stored local key envelope is missing.');
    error.code = 'LOCAL_KEY_NOT_FOUND';
    throw error;
  }

  const config = assertLocalKeyReadable();
  const raw = Buffer.from(envelope, 'base64');
  if (
    raw.length !== ENVELOPE_LENGTH ||
    raw.toString('base64') !== envelope ||
    raw[0] < 1
  ) {
    const error = new Error('Stored local key envelope is malformed.');
    error.code = 'LOCAL_KEY_DECRYPT_FAILED';
    throw error;
  }

  const keyId = raw[0];
  const key = config.keys.get(keyId);
  if (!key) {
    const error = new Error('Encryption key for the stored local key is unavailable.');
    error.code = 'LOCAL_KEY_KEY_UNAVAILABLE';
    error.statusCode = 503;
    throw error;
  }

  const nonce = raw.subarray(1, 1 + NONCE_LENGTH);
  const ciphertext = raw.subarray(1 + NONCE_LENGTH, raw.length - TAG_LENGTH);
  const tag = raw.subarray(raw.length - TAG_LENGTH);

  try {
    const decipher = crypto.createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_LENGTH });
    decipher.setAAD(buildAad(roomId, deviceId));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    if (!isValidLocalKey(plaintext)) {
      const error = new Error('Decrypted local key has an invalid format.');
      error.code = 'LOCAL_KEY_DECRYPT_FAILED';
      throw error;
    }
    return plaintext;
  } catch (error) {
    if (error.code === 'LOCAL_KEY_DECRYPT_FAILED') throw error;
    const wrapped = new Error('Stored local key could not be decrypted.');
    wrapped.code = 'LOCAL_KEY_DECRYPT_FAILED';
    throw wrapped;
  }
}

module.exports = {
  ALGORITHM,
  LOCAL_KEY_PATTERN,
  ENVELOPE_LENGTH,
  parseKeyMaterial,
  isLocalKeyEnabled,
  isValidLocalKey,
  readLocalKeyConfig,
  validateLocalKeyEnv,
  assertLocalKeyReadable,
  assertLocalKeyConfigured,
  encryptLocalKey,
  decryptLocalKey
};
