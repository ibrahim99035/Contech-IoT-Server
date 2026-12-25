/**
 * ConTech OTA wire protocol codec.
 *
 * Implements the fixed byte layouts used over MQTT:
 *   - 18-byte board request frame (little endian)
 *   - 120-byte signed manifest (56-byte prefix + 64-byte ECDSA P-256 signature)
 *   - 4-byte offset + image bytes chunk payload
 *
 * Nothing in this module signs manifests or holds a private key.
 * @module services/otaProtocol
 */

'use strict';

const crypto = require('crypto');

const REQUEST_FRAME_LEN = 18;
const REQUEST_MAGIC = Buffer.from('CTR1', 'ascii');
const REQUEST_TYPE_MANIFEST = 1;
const REQUEST_TYPE_CHUNK = 2;

const SLOT_A = 0;
const SLOT_B = 1;

const MANIFEST_LEN = 120;
const MANIFEST_PREFIX_LEN = 56;
const MANIFEST_SIGNATURE_LEN = 64;
const MANIFEST_MAGIC = Buffer.from('CTOTAM1\0', 'ascii');
const MANIFEST_FLAG_ALLOW_DOWNGRADE = 0x0001;

const MAX_IMAGE_SIZE = 520192;
const MAX_CHUNK_BYTES = 1024;
const SUPPORTED_HW_REV = 1;

class OtaProtocolError extends Error {
  constructor(message, code = 'OTA_PROTOCOL_ERROR') {
    super(message);
    this.name = 'OtaProtocolError';
    this.code = code;
  }
}

function asBuffer(value) {
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  return null;
}

function slotToLabel(slot) {
  if (slot === SLOT_A) return 'A';
  if (slot === SLOT_B) return 'B';
  return null;
}

/**
 * Parse a slot from canonical JSON/metadata values: "A"/"B" or 0/1.
 * @param {unknown} value
 * @returns {number|null}
 */
function parseSlotValue(value) {
  if (value === SLOT_A || value === SLOT_B) return value;
  if (value === 'A') return SLOT_A;
  if (value === 'B') return SLOT_B;
  return null;
}

function unpackVersion(packed) {
  const value = Number(packed) >>> 0;
  return {
    packed: value,
    major: (value >>> 24) & 0xff,
    minor: (value >>> 16) & 0xff,
    patch: value & 0xffff
  };
}

function packVersion(major, minor, patch) {
  if (!Number.isInteger(major) || major < 0 || major > 255) {
    throw new OtaProtocolError('major version must be an integer 0-255', 'OTA_VERSION_INVALID');
  }
  if (!Number.isInteger(minor) || minor < 0 || minor > 255) {
    throw new OtaProtocolError('minor version must be an integer 0-255', 'OTA_VERSION_INVALID');
  }
  if (!Number.isInteger(patch) || patch < 0 || patch > 65535) {
    throw new OtaProtocolError('patch version must be an integer 0-65535', 'OTA_VERSION_INVALID');
  }
  return (((major & 0xff) << 24) | ((minor & 0xff) << 16) | (patch & 0xffff)) >>> 0;
}

function formatVersion(packed) {
  const { major, minor, patch } = unpackVersion(packed);
  return `${major}.${minor}.${patch}`;
}

/**
 * Parse a human firmware version string such as "2.0.3" into packed form.
 * @param {unknown} text
 * @returns {number|null}
 */
function parseVersionString(text) {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(text ?? '').trim());
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (major > 255 || minor > 255 || patch > 65535) return null;
  return packVersion(major, minor, patch);
}

function normalizeHex(value, length) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!new RegExp(`^[0-9a-fA-F]{${length}}$`).test(trimmed)) return null;
  return trimmed.toLowerCase();
}

function parseSha256Hex(value) {
  return normalizeHex(value, 64);
}

/**
 * Accept key_id as an 8-char hex string or an unsigned 32-bit integer.
 * @param {unknown} value
 * @returns {number|null}
 */
function parseKeyId(value) {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) return null;
    return value >>> 0;
  }
  if (typeof value === 'string') {
    const hex = normalizeHex(value, 8);
    if (!hex) return null;
    return parseInt(hex, 16) >>> 0;
  }
  return null;
}

function keyIdToHex(keyId) {
  return (Number(keyId) >>> 0).toString(16).padStart(8, '0');
}

/**
 * Decode and validate an 18-byte board request frame.
 * Malformed frames return { valid: false } and are meant to be ignored silently.
 * @param {Buffer|Uint8Array} input
 */
function parseRequestFrame(input) {
  const buffer = asBuffer(input);
  if (!buffer) return { valid: false, reason: 'not-bytes' };
  if (buffer.length !== REQUEST_FRAME_LEN) return { valid: false, reason: 'wrong-length' };
  if (!buffer.subarray(0, 4).equals(REQUEST_MAGIC)) return { valid: false, reason: 'wrong-magic' };

  const type = buffer.readUInt8(4);
  if (type !== REQUEST_TYPE_MANIFEST && type !== REQUEST_TYPE_CHUNK) {
    return { valid: false, reason: 'unknown-type' };
  }

  const slot = buffer.readUInt8(5);
  if (slot !== SLOT_A && slot !== SLOT_B) {
    return { valid: false, reason: 'invalid-slot' };
  }

  return {
    valid: true,
    type,
    typeName: type === REQUEST_TYPE_MANIFEST ? 'manifest' : 'chunk',
    slot,
    slotLabel: slotToLabel(slot),
    hwRev: buffer.readUInt16LE(6),
    version: buffer.readUInt32LE(8),
    offset: buffer.readUInt32LE(12),
    maxLen: buffer.readUInt16LE(16)
  };
}

/**
 * Decode and structurally validate a 120-byte manifest.
 * Signature and key trust are checked separately.
 * @param {Buffer|Uint8Array} input
 */
function parseManifest(input) {
  const buffer = asBuffer(input);
  if (!buffer) return { valid: false, reason: 'not-bytes' };
  if (buffer.length !== MANIFEST_LEN) return { valid: false, reason: 'wrong-length' };
  if (!buffer.subarray(0, 8).equals(MANIFEST_MAGIC)) {
    return { valid: false, reason: 'wrong-magic' };
  }

  const keyId = buffer.readUInt32LE(8);
  const hwRev = buffer.readUInt16LE(12);
  const flags = buffer.readUInt16LE(14);
  if ((flags & ~MANIFEST_FLAG_ALLOW_DOWNGRADE) !== 0) {
    return { valid: false, reason: 'invalid-flags' };
  }

  const versionPacked = buffer.readUInt32LE(16);
  const size = buffer.readUInt32LE(20);
  const sha256 = buffer.subarray(24, 56);
  const signature = buffer.subarray(56, 120);
  const prefix = buffer.subarray(0, MANIFEST_PREFIX_LEN);

  return {
    valid: true,
    buffer,
    keyId,
    keyIdHex: keyIdToHex(keyId),
    hwRev,
    flags,
    allowDowngrade: (flags & MANIFEST_FLAG_ALLOW_DOWNGRADE) !== 0,
    versionPacked,
    version: formatVersion(versionPacked),
    size,
    sha256,
    sha256Hex: sha256.toString('hex'),
    signature,
    prefix
  };
}

/**
 * Build a chunk payload: 4-byte little-endian offset followed by image bytes.
 * @param {number} offset
 * @param {Buffer|Uint8Array} imageBytes
 */
function buildChunkPayload(offset, imageBytes) {
  if (!Number.isInteger(offset) || offset < 0 || offset > 0xffffffff) {
    throw new OtaProtocolError('chunk offset must be an unsigned 32-bit integer', 'OTA_CHUNK_OFFSET_INVALID');
  }
  const bytes = asBuffer(imageBytes);
  if (!bytes || bytes.length === 0) {
    throw new OtaProtocolError('chunk payload must contain at least one image byte', 'OTA_CHUNK_EMPTY');
  }
  const header = Buffer.alloc(4);
  header.writeUInt32LE(offset >>> 0, 0);
  return Buffer.concat([header, bytes]);
}

/**
 * Decode a chunk payload (useful for tests/diagnostics).
 * @param {Buffer|Uint8Array} input
 */
function parseChunkPayload(input) {
  const buffer = asBuffer(input);
  if (!buffer) return { valid: false, reason: 'not-bytes' };
  if (buffer.length <= 4) return { valid: false, reason: 'empty-chunk' };
  return {
    valid: true,
    offset: buffer.readUInt32LE(0),
    data: buffer.subarray(4)
  };
}

/**
 * Derive the 4-byte key id from the 65-byte uncompressed P-256 public point.
 * The first four SHA-256 digest bytes are stored little-endian in the manifest,
 * which is the same numeric value as reading them as a uint32 LE.
 * @param {Buffer|Uint8Array} point
 */
function deriveKeyIdFromPoint(point) {
  const buffer = asBuffer(point);
  if (!buffer || buffer.length !== 65 || buffer[0] !== 0x04) {
    throw new OtaProtocolError('expected a 65-byte uncompressed P-256 public point', 'OTA_PUBLIC_KEY_INVALID');
  }
  const digest = crypto.createHash('sha256').update(buffer).digest();
  const keyId = digest.readUInt32LE(0);
  return {
    keyId,
    keyIdHex: keyIdToHex(keyId),
    point: buffer
  };
}

function publicKeyToPoint(keyObject) {
  if (!keyObject || keyObject.asymmetricKeyType !== 'ec') {
    throw new OtaProtocolError('public key is not an EC key', 'OTA_PUBLIC_KEY_INVALID');
  }
  const details = keyObject.asymmetricKeyDetails || {};
  if (details.namedCurve !== 'prime256v1' && details.namedCurve !== 'P-256') {
    throw new OtaProtocolError('public key must use curve P-256', 'OTA_PUBLIC_KEY_INVALID');
  }
  const jwk = keyObject.export({ format: 'jwk' });
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new OtaProtocolError('public key JWK is missing P-256 coordinates', 'OTA_PUBLIC_KEY_INVALID');
  }
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  if (x.length !== 32 || y.length !== 32) {
    throw new OtaProtocolError('public key coordinates have an invalid length', 'OTA_PUBLIC_KEY_INVALID');
  }
  return Buffer.concat([Buffer.from([0x04]), x, y]);
}

/**
 * Load and validate the optional manifest verification public key.
 * Accepts PEM ("BEGIN PUBLIC KEY") or 65-byte (or 64-byte x||y) hex point.
 * Returns null when OTA_MANIFEST_PUBLIC_KEY is not configured.
 * @param {string} [rawValue]
 */
function loadOtaPublicKey(rawValue = process.env.OTA_MANIFEST_PUBLIC_KEY) {
  const raw = String(rawValue ?? '').trim();
  if (!raw) return null;

  try {
    let keyObject;
    if (raw.includes('BEGIN PUBLIC KEY')) {
      const pem = raw.replace(/\\n/g, '\n');
      keyObject = crypto.createPublicKey({ key: pem, format: 'pem' });
    } else {
      const hex = raw.replace(/^0x/i, '').replace(/\s+/g, '');
      if (!/^[0-9a-fA-F]+$/.test(hex)) {
        throw new OtaProtocolError('public key must be PEM or hex', 'OTA_PUBLIC_KEY_INVALID');
      }
      let point = Buffer.from(hex, 'hex');
      if (point.length === 64) {
        point = Buffer.concat([Buffer.from([0x04]), point]);
      }
      if (point.length !== 65 || point[0] !== 0x04) {
        throw new OtaProtocolError('hex public key must be a 65-byte uncompressed point', 'OTA_PUBLIC_KEY_INVALID');
      }
      keyObject = crypto.createPublicKey({
        key: {
          kty: 'EC',
          crv: 'P-256',
          x: point.subarray(1, 33).toString('base64url'),
          y: point.subarray(33, 65).toString('base64url')
        },
        format: 'jwk'
      });
    }

    const point = publicKeyToPoint(keyObject);
    const derived = deriveKeyIdFromPoint(point);
    return {
      keyObject,
      point,
      keyId: derived.keyId,
      keyIdHex: derived.keyIdHex
    };
  } catch (error) {
    if (error instanceof OtaProtocolError) {
      throw new OtaProtocolError(
        `OTA_MANIFEST_PUBLIC_KEY is invalid: ${error.message}`,
        'OTA_MANIFEST_PUBLIC_KEY_INVALID'
      );
    }
    throw new OtaProtocolError(
      `OTA_MANIFEST_PUBLIC_KEY is invalid: ${error.message}`,
      'OTA_MANIFEST_PUBLIC_KEY_INVALID'
    );
  }
}

/**
 * Verify a manifest's ECDSA P-256 signature (raw r||s, 64 bytes) over its
 * 56-byte prefix and check the derived key id.
 * @param {object} manifest parsed manifest
 * @param {object} publicKeyInfo result of loadOtaPublicKey
 */
function verifyManifestSignature(manifest, publicKeyInfo) {
  if (!manifest || !manifest.valid || !publicKeyInfo) return false;
  if (manifest.keyId !== publicKeyInfo.keyId) return false;
  try {
    return crypto.verify(
      'sha256',
      manifest.prefix,
      { key: publicKeyInfo.keyObject, dsaEncoding: 'ieee-p1363' },
      manifest.signature
    );
  } catch {
    return false;
  }
}

module.exports = {
  REQUEST_FRAME_LEN,
  REQUEST_MAGIC,
  REQUEST_TYPE_MANIFEST,
  REQUEST_TYPE_CHUNK,
  SLOT_A,
  SLOT_B,
  MANIFEST_LEN,
  MANIFEST_PREFIX_LEN,
  MANIFEST_SIGNATURE_LEN,
  MANIFEST_MAGIC,
  MANIFEST_FLAG_ALLOW_DOWNGRADE,
  MAX_IMAGE_SIZE,
  MAX_CHUNK_BYTES,
  SUPPORTED_HW_REV,
  OtaProtocolError,
  slotToLabel,
  parseSlotValue,
  packVersion,
  unpackVersion,
  formatVersion,
  parseVersionString,
  parseSha256Hex,
  parseKeyId,
  keyIdToHex,
  parseRequestFrame,
  parseManifest,
  buildChunkPayload,
  parseChunkPayload,
  deriveKeyIdFromPoint,
  loadOtaPublicKey,
  verifyManifestSignature
};
