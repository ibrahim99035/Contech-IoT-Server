/**
 * OTA release management, serving sessions, trigger state and diag observation.
 *
 * The firmware contract is intentionally strict:
 *   - only `hw_rev = 1` is supported;
 *   - a board is answered only when a release exists for its exact (hw_rev, slot);
 *   - the 120-byte manifest is authoritative and is never re-signed server-side;
 *   - malformed frames / missing releases / corrupted binaries are answered with
 *     silence, never with an error payload;
 *   - there is no OTA progress/status topic: `diag.fw` + `diag.slot` are the only
 *     completion signal.
 *
 * @module services/otaService
 */

'use strict';

const path = require('path');
const crypto = require('crypto');

const mongoose = require('mongoose');

const Room = require('../models/Room');
const OtaRelease = require('../models/OtaRelease');
const OtaRoomState = require('../models/OtaRoomState');
const OtaPendingTrigger = require('../models/OtaPendingTrigger');
const logger = require('../config/logger');
const {
  SUPPORTED_HW_REV,
  REQUEST_TYPE_MANIFEST,
  MAX_IMAGE_SIZE,
  MAX_CHUNK_BYTES,
  parseManifest,
  parseRequestFrame,
  buildChunkPayload,
  parseSlotValue,
  slotToLabel,
  parseKeyId,
  keyIdToHex,
  parseSha256Hex,
  parseVersionString,
  formatVersion,
  loadOtaPublicKey,
  verifyManifestSignature
} = require('./otaProtocol');
const {
  writeReleaseFiles,
  removeReleaseFiles,
  loadVerifiedRelease,
  readReleaseImageChunk,
  sha256Hex
} = require('./otaStorage');
const otaPublisher = require('../mqtt/publishers/otaPublisher');
const { roomEspConnections, roomPresenceClients } = require('../mqtt/context');

const DEFAULT_SESSION_IDLE_TIMEOUT_MS = 120000;
const DEFAULT_TRIGGER_COOLDOWN_MS = 5000;
const DEFAULT_PENDING_TRIGGER_TTL_MS = 24 * 60 * 60 * 1000;
const MAX_TRIGGER_BATCH = 200;
const MAX_JSON_METADATA_BYTES = 256 * 1024;
const OBJECT_ID_PATTERN = /^[0-9a-f]{24}$/i;

class OtaServiceError extends Error {
  constructor(message, statusCode = 400, code = 'OTA_ERROR', details = undefined) {
    super(message);
    this.name = 'OtaServiceError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

// ── Runtime state (write-through to MongoDB) ────────────────────────────────
// Maps act as the in-process working set; sessions, pending triggers, recent
// trigger cooldowns and observations are persisted in MongoDB so an API
// container restart/deploy does not lose an in-flight transfer or offline trigger.
const sessions = new Map(); // roomId -> active OTA session
const pendingTriggers = new Map(); // roomId -> one pending offline trigger
const recentTriggers = new Map(); // roomId -> most recent trigger for cooldown/reuse
const observations = new Map(); // roomId -> latest request/diag/served/completion
let triggerSequence = 0;
let stateLoaded = false;
let stateLoadingPromise = null;
let persistenceChain = Promise.resolve();

function enqueuePersistence(task) {
  const run = persistenceChain.catch(() => {}).then(task);
  persistenceChain = run.catch(() => {});
  return run;
}

function serializeSession(session) {
  if (!session) return null;
  const copy = { ...session };
  delete copy.manifestBuffer;
  copy.servedOffsets = Array.from(
    session.servedOffsets instanceof Map ? session.servedOffsets.entries() : []
  );
  return copy;
}

function deserializeSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const servedOffsets = new Map();
  if (Array.isArray(raw.servedOffsets)) {
    for (const pair of raw.servedOffsets) {
      if (Array.isArray(pair) && pair.length === 2) {
        servedOffsets.set(Number(pair[0]), Number(pair[1]));
      }
    }
  } else if (raw.servedOffsets && typeof raw.servedOffsets === 'object') {
    for (const [offset, length] of Object.entries(raw.servedOffsets)) {
      servedOffsets.set(Number(offset), Number(length));
    }
  }
  return {
    ...raw,
    manifestBuffer: null,
    imageIdentity: raw.imageIdentity && typeof raw.imageIdentity === 'object'
      ? raw.imageIdentity
      : null,
    servedOffsets
  };
}

function pendingFromDocument(doc) {
  return {
    triggerId: String(doc.triggerId),
    roomId: String(doc.roomId),
    boardId: String(doc.boardId),
    createdAt: new Date(doc.createdAt).toISOString(),
    expiresAt: new Date(doc.expiresAt).toISOString(),
    requestedBy: doc.requestedBy ? String(doc.requestedBy) : null
  };
}

async function ensureStateLoaded() {
  if (stateLoaded) return;
  if (!stateLoadingPromise) {
    stateLoadingPromise = (async () => {
      const now = Date.now();
      const [roomDocs, pendingDocs] = await Promise.all([
        OtaRoomState.find({}).lean(),
        OtaPendingTrigger.find({ expiresAt: { $gt: new Date(now) } }).lean()
      ]);
      if (stateLoaded) return;
      for (const doc of roomDocs) {
        const roomId = String(doc.roomId);
        if (doc.session) {
          const session = deserializeSession(doc.session);
          if (session) sessions.set(roomId, session);
        }
        if (doc.recentTrigger) recentTriggers.set(roomId, { ...doc.recentTrigger });
        if (doc.observation) observations.set(roomId, { ...doc.observation });
      }
      for (const doc of pendingDocs) {
        pendingTriggers.set(String(doc.roomId), pendingFromDocument(doc));
      }
      stateLoaded = true;
      await OtaPendingTrigger.deleteMany({ expiresAt: { $lte: new Date(now) } }).catch((error) => {
        logger.warn('Could not clean expired OTA pending triggers during load', {
          error: error.message
        });
      });
    })();
    try {
      await stateLoadingPromise;
    } finally {
      stateLoadingPromise = null;
    }
  } else {
    await stateLoadingPromise;
  }
}

function persistRoomState(roomId) {
  const key = String(roomId);
  return enqueuePersistence(async () => {
    const session = sessions.get(key);
    const recentTrigger = recentTriggers.get(key);
    const observation = observations.get(key);
    if (!session && !recentTrigger && !observation) {
      await OtaRoomState.deleteOne({ roomId: key });
      return;
    }
    await OtaRoomState.updateOne(
      { roomId: key },
      {
        $set: {
          roomId: key,
          session: session ? serializeSession(session) : null,
          recentTrigger: recentTrigger ? { ...recentTrigger } : null,
          observation: observation ? { ...observation } : null
        }
      },
      { upsert: true }
    );
  });
}

function persistPendingTrigger(roomId) {
  const key = String(roomId);
  return enqueuePersistence(async () => {
    const pending = pendingTriggers.get(key);
    if (!pending) {
      await OtaPendingTrigger.deleteOne({ roomId: key });
      return;
    }
    await OtaPendingTrigger.updateOne(
      { roomId: key },
      {
        $set: {
          roomId: key,
          triggerId: pending.triggerId,
          boardId: pending.boardId,
          createdAt: new Date(pending.createdAt),
          expiresAt: new Date(pending.expiresAt),
          requestedBy: pending.requestedBy || null
        }
      },
      { upsert: true }
    );
  });
}

function positiveIntEnv(name, defaultValue) {
  const raw = Number(process.env[name]);
  return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : defaultValue;
}

function getSessionIdleTimeoutMs() {
  return positiveIntEnv('OTA_SESSION_IDLE_TIMEOUT_MS', DEFAULT_SESSION_IDLE_TIMEOUT_MS);
}

function getTriggerCooldownMs() {
  return positiveIntEnv('OTA_TRIGGER_COOLDOWN_MS', DEFAULT_TRIGGER_COOLDOWN_MS);
}

function getPendingTriggerTtlMs() {
  return positiveIntEnv('OTA_PENDING_TRIGGER_TTL_MS', DEFAULT_PENDING_TRIGGER_TTL_MS);
}

function nextTriggerId(now = Date.now()) {
  triggerSequence += 1;
  return `ota-trigger-${now}-${triggerSequence}-${crypto.randomBytes(3).toString('hex')}`;
}

function getObservation(roomId) {
  return observations.get(String(roomId)) || null;
}

function updateObservation(roomId, patch) {
  const key = String(roomId);
  const current = observations.get(key) || {};
  observations.set(key, { ...current, ...patch });
  return observations.get(key);
}

async function pruneExpiredSessions(now = Date.now()) {
  await ensureStateLoaded();
  const timeout = getSessionIdleTimeoutMs();
  let removed = 0;
  for (const [roomId, session] of sessions.entries()) {
    if (now - session.lastActivityAt > timeout) {
      sessions.delete(roomId);
      removed += 1;
      logger.info('OTA session expired after idle timeout', {
        roomId,
        sessionId: session.id,
        idleMs: now - session.lastActivityAt
      });
      await persistRoomState(roomId);
    }
  }
  return removed;
}

async function pruneExpiredPendingTriggers(now = Date.now()) {
  await ensureStateLoaded();
  let removed = 0;
  for (const [roomId, pending] of pendingTriggers.entries()) {
    const expiresAt = Date.parse(pending.expiresAt);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      pendingTriggers.delete(roomId);
      removed += 1;
      logger.info('OTA pending trigger expired', {
        roomId,
        triggerId: pending.triggerId,
        expiresAt: pending.expiresAt
      });
      await persistPendingTrigger(roomId);
    }
  }
  return removed;
}

function sessionSummary(session) {
  return {
    id: session.id,
    roomId: session.roomId,
    boardId: session.boardId,
    hw_rev: session.hw_rev,
    slot: slotToLabel(session.slot),
    slot_value: session.slot,
    releaseId: session.releaseId,
    version_packed: session.version_packed,
    version: session.version,
    size: session.size,
    sha256: session.sha256,
    startedAt: new Date(session.startedAt).toISOString(),
    lastActivityAt: new Date(session.lastActivityAt).toISOString(),
    manifestRequests: session.manifestRequests,
    chunkRequests: session.chunkRequests,
    chunksServed: session.chunksServed,
    bytesServed: session.bytesServed,
    fullyServed: session.bytesServed >= session.size
  };
}

async function resetOtaState() {
  sessions.clear();
  pendingTriggers.clear();
  recentTriggers.clear();
  observations.clear();
  triggerSequence = 0;
  stateLoaded = true;
  stateLoadingPromise = null;
  if (mongoose.connection.readyState !== 1) return;
  await enqueuePersistence(async () => {
    await Promise.all([
      OtaRoomState.deleteMany({}),
      OtaPendingTrigger.deleteMany({})
    ]);
  });
}

/**
 * Drop the in-process cache and reload persisted state from MongoDB. Used to
 * verify that a deploy/restart preserves active sessions and pending triggers.
 */
async function reloadOtaState() {
  await persistenceChain.catch(() => {});
  sessions.clear();
  pendingTriggers.clear();
  recentTriggers.clear();
  observations.clear();
  triggerSequence = 0;
  stateLoaded = false;
  stateLoadingPromise = null;
  await ensureStateLoaded();
}

function isBoardOnline(roomId) {
  const key = String(roomId || '');
  if (!key) return false;
  const connections = roomEspConnections.get(key);
  if (connections && connections.size > 0) return true;
  const clients = roomPresenceClients.get(key);
  return Boolean(clients && clients.size > 0);
}

// ── Release validation / presentation ────────────────────────────────────────

function releaseToJson(release) {
  const doc = typeof release.toObject === 'function' ? release.toObject() : release;
  const flags = Number(doc.flags || 0);
  return {
    id: String(doc._id),
    _id: doc._id,
    hw_rev: doc.hw_rev,
    slot: slotToLabel(doc.slot),
    slot_value: doc.slot,
    version_packed: doc.version_packed,
    version: doc.version || formatVersion(doc.version_packed),
    size: doc.size,
    sha256: doc.sha256,
    key_id: keyIdToHex(doc.key_id),
    key_id_value: Number(doc.key_id),
    flags,
    allow_downgrade: Boolean(flags & 0x0001),
    name: doc.name || null,
    uploaded_by: doc.uploaded_by ? String(doc.uploaded_by._id || doc.uploaded_by) : null,
    createdAt: doc.createdAt || null,
    updatedAt: doc.updatedAt || null
  };
}

function hasOwnField(object, field) {
  return Object.prototype.hasOwnProperty.call(object, field);
}

function requiredJsonField(meta, field) {
  if (!hasOwnField(meta, field) || meta[field] === undefined || meta[field] === null || meta[field] === '') {
    throw new OtaServiceError(`Release metadata is missing required field "${field}"`, 400, 'OTA_METADATA_INVALID');
  }
  return meta[field];
}

function parseJsonUnsigned(value, field, max = 0xffffffff) {
  let number;
  if (typeof value === 'number') {
    number = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    number = Number(value.trim());
  } else {
    throw new OtaServiceError(`Release metadata field "${field}" must be an unsigned integer`, 400, 'OTA_METADATA_INVALID');
  }
  if (!Number.isInteger(number) || number < 0 || number > max) {
    throw new OtaServiceError(`Release metadata field "${field}" is out of range`, 400, 'OTA_METADATA_INVALID');
  }
  return number;
}

function classifyUploadFiles(files) {
  if (!Array.isArray(files) || files.length !== 3) {
    throw new OtaServiceError(
      'Upload exactly three files: <name>.bin, <name>.manifest and <name>.json',
      400,
      'OTA_UPLOAD_INVALID'
    );
  }

  const byExtension = new Map();
  let baseName = null;

  for (const file of files) {
    if (!file || !Buffer.isBuffer(file.buffer)) {
      throw new OtaServiceError('Uploaded file content is missing', 400, 'OTA_UPLOAD_INVALID');
    }
    const originalName = path.basename(String(file.originalname || ''));
    const extension = path.extname(originalName).toLowerCase();
    if (!['.bin', '.manifest', '.json'].includes(extension)) {
      throw new OtaServiceError(
        `Unsupported OTA upload file "${originalName || '(unnamed)'}"; expected .bin, .manifest and .json`,
        400,
        'OTA_UPLOAD_INVALID'
      );
    }
    if (byExtension.has(extension)) {
      throw new OtaServiceError(`Duplicate OTA upload file for extension ${extension}`, 400, 'OTA_UPLOAD_INVALID');
    }
    const base = originalName.slice(0, originalName.length - path.extname(originalName).length);
    if (!base) {
      throw new OtaServiceError('OTA upload file names must include a base name', 400, 'OTA_UPLOAD_INVALID');
    }
    if (baseName === null) baseName = base;
    else if (base !== baseName) {
      throw new OtaServiceError(
        'All three OTA upload files must share the same base name',
        400,
        'OTA_UPLOAD_INVALID'
      );
    }
    byExtension.set(extension, file);
  }

  for (const extension of ['.bin', '.manifest', '.json']) {
    if (!byExtension.has(extension)) {
      throw new OtaServiceError(
        `OTA upload is missing the ${extension} file`,
        400,
        'OTA_UPLOAD_INVALID'
      );
    }
  }

  return {
    baseName,
    bin: byExtension.get('.bin'),
    manifest: byExtension.get('.manifest'),
    json: byExtension.get('.json')
  };
}

function validateReleaseMetadata({ baseName, binFile, manifestFile, jsonFile, publicKey }) {
  if (binFile.buffer.length > MAX_IMAGE_SIZE) {
    throw new OtaServiceError(
      `Firmware image is larger than the ${MAX_IMAGE_SIZE}-byte slot limit`,
      400,
      'OTA_IMAGE_TOO_LARGE'
    );
  }
  if (jsonFile.buffer.length > MAX_JSON_METADATA_BYTES) {
    throw new OtaServiceError('Release metadata JSON is too large', 400, 'OTA_METADATA_INVALID');
  }

  const manifest = parseManifest(manifestFile.buffer);
  if (!manifest.valid) {
    throw new OtaServiceError(
      `Manifest is invalid: ${manifest.reason}`,
      400,
      'OTA_MANIFEST_INVALID'
    );
  }
  if (manifest.hwRev !== SUPPORTED_HW_REV) {
    throw new OtaServiceError(
      `Unsupported hardware revision ${manifest.hwRev}; only hw_rev ${SUPPORTED_HW_REV} is supported`,
      400,
      'OTA_UNSUPPORTED_HW_REV'
    );
  }
  if (manifest.size === 0) {
    throw new OtaServiceError('Manifest image size must not be zero', 400, 'OTA_MANIFEST_INVALID');
  }
  if (manifest.size > MAX_IMAGE_SIZE) {
    throw new OtaServiceError(
      `Manifest image size ${manifest.size} exceeds the ${MAX_IMAGE_SIZE}-byte slot limit`,
      400,
      'OTA_IMAGE_TOO_LARGE'
    );
  }
  if (manifest.size % 4 !== 0) {
    throw new OtaServiceError('Manifest image size must be a multiple of 4', 400, 'OTA_IMAGE_ALIGNMENT');
  }

  let metadata;
  try {
    metadata = JSON.parse(jsonFile.buffer.toString('utf8'));
  } catch {
    throw new OtaServiceError('Release metadata JSON is not valid JSON', 400, 'OTA_METADATA_INVALID');
  }
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new OtaServiceError('Release metadata JSON must be an object', 400, 'OTA_METADATA_INVALID');
  }

  const hwRev = parseJsonUnsigned(requiredJsonField(metadata, 'hw_rev'), 'hw_rev', 0xffff);
  const slot = parseSlotValue(requiredJsonField(metadata, 'slot'));
  if (slot === null) {
    throw new OtaServiceError('Release metadata slot must be "A", "B", 0 or 1', 400, 'OTA_METADATA_INVALID');
  }
  const versionPacked = parseJsonUnsigned(
    requiredJsonField(metadata, 'version_packed'),
    'version_packed'
  );
  const size = parseJsonUnsigned(requiredJsonField(metadata, 'size'), 'size');
  const sha256 = parseSha256Hex(requiredJsonField(metadata, 'sha256'));
  if (!sha256) {
    throw new OtaServiceError('Release metadata sha256 must be 64 hex characters', 400, 'OTA_METADATA_INVALID');
  }
  const keyId = parseKeyId(requiredJsonField(metadata, 'key_id'));
  if (keyId === null) {
    throw new OtaServiceError(
      'Release metadata key_id must be an unsigned 32-bit integer or 8 hex characters',
      400,
      'OTA_METADATA_INVALID'
    );
  }

  if (hwRev !== SUPPORTED_HW_REV) {
    throw new OtaServiceError(
      `Unsupported hardware revision ${hwRev}; only hw_rev ${SUPPORTED_HW_REV} is supported`,
      400,
      'OTA_UNSUPPORTED_HW_REV'
    );
  }
  if (hwRev !== manifest.hwRev) {
    throw new OtaServiceError('Release metadata hw_rev does not match the manifest', 400, 'OTA_METADATA_MISMATCH');
  }
  if (versionPacked !== manifest.versionPacked) {
    throw new OtaServiceError('Release metadata version_packed does not match the manifest', 400, 'OTA_METADATA_MISMATCH');
  }
  if (size !== manifest.size) {
    throw new OtaServiceError('Release metadata size does not match the manifest', 400, 'OTA_METADATA_MISMATCH');
  }
  if (sha256 !== manifest.sha256Hex) {
    throw new OtaServiceError('Release metadata sha256 does not match the manifest', 400, 'OTA_METADATA_MISMATCH');
  }
  if (keyId !== manifest.keyId) {
    throw new OtaServiceError('Release metadata key_id does not match the manifest', 400, 'OTA_METADATA_MISMATCH');
  }
  if (binFile.buffer.length !== manifest.size) {
    throw new OtaServiceError('Firmware image length does not match the manifest size', 400, 'OTA_IMAGE_SIZE_MISMATCH');
  }
  if (sha256Hex(binFile.buffer) !== manifest.sha256Hex) {
    throw new OtaServiceError('Firmware image SHA-256 does not match the manifest', 400, 'OTA_IMAGE_HASH_MISMATCH');
  }

  if (!publicKey || !verifyManifestSignature(manifest, publicKey)) {
    throw new OtaServiceError(
      'Manifest ECDSA signature is invalid or does not match the configured public key',
      400,
      'OTA_SIGNATURE_INVALID'
    );
  }

  return {
    baseName,
    manifest,
    metadata: {
      hw_rev: hwRev,
      slot,
      version_packed: versionPacked,
      version: formatVersion(versionPacked),
      size,
      sha256,
      key_id: keyId,
      flags: manifest.flags,
      manifest_sha256: sha256Hex(manifestFile.buffer),
      slotLabel: slotToLabel(slot)
    }
  };
}

async function uploadRelease({ files, uploadedBy = null }) {
  const classified = classifyUploadFiles(files);

  let publicKey;
  try {
    publicKey = loadOtaPublicKey();
  } catch (error) {
    throw new OtaServiceError(
      error.message,
      500,
      error.code || 'OTA_MANIFEST_PUBLIC_KEY_INVALID'
    );
  }
  if (!publicKey) {
    throw new OtaServiceError(
      'OTA_MANIFEST_PUBLIC_KEY is not configured; refusing unverified OTA release uploads',
      503,
      'OTA_MANIFEST_PUBLIC_KEY_MISSING'
    );
  }

  const validated = validateReleaseMetadata({
    baseName: classified.baseName,
    binFile: classified.bin,
    manifestFile: classified.manifest,
    jsonFile: classified.json,
    publicKey
  });
  const meta = validated.metadata;

  const existing = await OtaRelease.findOne({
    hw_rev: meta.hw_rev,
    slot: meta.slot,
    version_packed: meta.version_packed
  }).select('_id').lean();
  if (existing) {
    throw new OtaServiceError(
      `Release version ${meta.version} for slot ${meta.slotLabel} already exists`,
      409,
      'OTA_RELEASE_CONFLICT'
    );
  }

  const storageKey = [
    `hw${meta.hw_rev}`,
    `slot${meta.slotLabel}`,
    `v${meta.version_packed}`,
    meta.sha256.slice(0, 12),
    crypto.randomBytes(4).toString('hex')
  ].join('-');

  await writeReleaseFiles({
    storageKey,
    image: classified.bin.buffer,
    manifest: classified.manifest.buffer,
    metadata: {
      ...meta,
      name: classified.baseName,
      uploaded_by: uploadedBy,
      uploaded_at: new Date().toISOString()
    }
  });

  let created;
  try {
    created = await OtaRelease.create({
      hw_rev: meta.hw_rev,
      slot: meta.slot,
      version_packed: meta.version_packed,
      version: meta.version,
      size: meta.size,
      sha256: meta.sha256,
      key_id: meta.key_id,
      flags: meta.flags,
      name: classified.baseName,
      storage_key: storageKey,
      manifest_sha256: meta.manifest_sha256,
      uploaded_by: uploadedBy
    });
  } catch (error) {
    await removeReleaseFiles(storageKey);
    if (error && error.code === 11000) {
      throw new OtaServiceError(
        `Release version ${meta.version} for slot ${meta.slotLabel} already exists`,
        409,
        'OTA_RELEASE_CONFLICT'
      );
    }
    throw error;
  }

  logger.info('OTA release uploaded', {
    releaseId: String(created._id),
    hwRev: meta.hw_rev,
    slot: meta.slotLabel,
    version: meta.version,
    size: meta.size,
    keyId: keyIdToHex(meta.key_id),
    signedVerified: true
  });

  return releaseToJson(created);
}

async function selectLatestRelease(hwRev, slot) {
  return OtaRelease.findOne({ hw_rev: hwRev, slot })
    .sort({ version_packed: -1, createdAt: -1 })
    .lean();
}

async function listReleases({ hwRev, slot } = {}) {
  const query = {};
  if (hwRev !== undefined && hwRev !== null && hwRev !== '') {
    query.hw_rev = parseJsonUnsigned(String(hwRev), 'hw_rev', 0xffff);
  }
  if (slot !== undefined && slot !== null && slot !== '') {
    const parsed = parseSlotValue(/^\d+$/.test(String(slot)) ? Number(slot) : slot);
    if (parsed === null) {
      throw new OtaServiceError('slot filter must be "A", "B", 0 or 1', 400, 'OTA_RELEASE_FILTER_INVALID');
    }
    query.slot = parsed;
  }
  const releases = await OtaRelease.find(query)
    .sort({ hw_rev: 1, slot: 1, version_packed: -1, createdAt: -1 })
    .lean();
  return releases.map(releaseToJson);
}

async function getReleaseById(id) {
  if (!OBJECT_ID_PATTERN.test(String(id || ''))) {
    throw new OtaServiceError('Invalid OTA release id', 400, 'OTA_RELEASE_ID_INVALID');
  }
  const release = await OtaRelease.findById(id).lean();
  if (!release) {
    throw new OtaServiceError('OTA release not found', 404, 'OTA_RELEASE_NOT_FOUND');
  }
  return releaseToJson(release);
}

async function dropSessionsForRelease(releaseId) {
  await ensureStateLoaded();
  const key = String(releaseId);
  const removedRooms = [];
  for (const [roomId, session] of sessions.entries()) {
    if (session.releaseId === key) {
      sessions.delete(roomId);
      removedRooms.push(roomId);
    }
  }
  for (const roomId of removedRooms) {
    await persistRoomState(roomId);
  }
}

async function deleteRelease(id) {
  if (!OBJECT_ID_PATTERN.test(String(id || ''))) {
    throw new OtaServiceError('Invalid OTA release id', 400, 'OTA_RELEASE_ID_INVALID');
  }
  const deleted = await OtaRelease.findByIdAndDelete(id);
  if (!deleted) {
    throw new OtaServiceError('OTA release not found', 404, 'OTA_RELEASE_NOT_FOUND');
  }
  await dropSessionsForRelease(deleted._id);
  await removeReleaseFiles(deleted.storage_key);
  logger.info('OTA release deleted', {
    releaseId: String(deleted._id),
    hwRev: deleted.hw_rev,
    slot: slotToLabel(deleted.slot),
    version: deleted.version
  });
  return releaseToJson(deleted);
}

// ── Board request / diag handling ────────────────────────────────────────────

async function handleManifestRequest({ roomId, boardId, frame }) {
  const roomKey = String(roomId);
  const now = Date.now();
  await ensureStateLoaded();
  await pruneExpiredSessions(now);
  const finish = (result) => persistRoomState(roomKey).then(() => result);

  updateObservation(roomKey, {
    lastRequest: {
      type: 'manifest',
      boardId,
      hw_rev: frame.hwRev,
      slot: frame.slotLabel,
      running_version_packed: frame.version,
      running_version: formatVersion(frame.version),
      at: new Date(now).toISOString()
    }
  });

  if (frame.hwRev !== SUPPORTED_HW_REV) {
    return finish({ answered: false, reason: 'unsupported-hw-rev' });
  }

  const release = await selectLatestRelease(frame.hwRev, frame.slot);
  if (!release) {
    // No release for this exact pair: answer nothing. Drop a stale session so
    // the board cannot keep receiving chunks for a removed/wrong slot.
    sessions.delete(roomKey);
    return finish({ answered: false, reason: 'no-release' });
  }

  let verified;
  try {
    verified = await loadVerifiedRelease(release);
  } catch (error) {
    logger.error('Refusing to serve corrupted or unreadable OTA release', {
      roomId: roomKey,
      boardId,
      releaseId: String(release._id),
      error: error.message
    });
    updateObservation(roomKey, {
      lastError: {
        code: error.code || 'OTA_RELEASE_CORRUPTED',
        message: error.message,
        releaseId: String(release._id),
        at: new Date(now).toISOString()
      }
    });
    const existing = sessions.get(roomKey);
    if (existing && existing.releaseId === String(release._id)) {
      sessions.delete(roomKey);
    }
    return finish({ answered: false, reason: 'release-corrupted' });
  }

  const releaseVersion = verified.manifest.versionPacked >>> 0;
  const runningVersion = frame.version >>> 0;
  const allowDowngrade = Boolean(verified.manifest.allowDowngrade);
  if (releaseVersion <= runningVersion && !allowDowngrade) {
    sessions.delete(roomKey);
    const reason = releaseVersion === runningVersion ? 'already-at-version' : 'downgrade-not-allowed';
    updateObservation(roomKey, {
      lastSkip: {
        reason,
        releaseId: String(release._id),
        release_version: verified.manifest.version,
        release_version_packed: releaseVersion,
        running_version: formatVersion(runningVersion),
        running_version_packed: runningVersion,
        allow_downgrade: allowDowngrade,
        at: new Date(now).toISOString()
      }
    });
    logger.info('OTA manifest request skipped by version policy', {
      roomId: roomKey,
      boardId,
      reason,
      releaseVersion: verified.manifest.version,
      runningVersion: formatVersion(runningVersion),
      allowDowngrade
    });
    return finish({
      answered: false,
      reason,
      runningVersionPacked: runningVersion,
      releaseVersionPacked: releaseVersion
    });
  }

  let session = sessions.get(roomKey);
  let reused = false;
  let createdSession = false;

  if (
    session
    && session.releaseId === String(release._id)
    && session.slot === frame.slot
    && session.hw_rev === frame.hwRev
  ) {
    reused = true;
    session.boardId = boardId;
    session.manifestBuffer = verified.manifestBuffer;
    session.storageKey = release.storage_key;
    session.imageIdentity = verified.imageIdentity;
    session.manifestRequests += 1;
    session.lastActivityAt = now;
  } else {
    const sessionId = `ota-session-${now}-${crypto.randomBytes(4).toString('hex')}`;
    session = {
      id: sessionId,
      roomId: roomKey,
      boardId,
      hw_rev: frame.hwRev,
      slot: frame.slot,
      releaseId: String(release._id),
      version_packed: Number(release.version_packed),
      version: release.version,
      size: Number(release.size),
      sha256: release.sha256,
      manifestBuffer: verified.manifestBuffer,
      storageKey: release.storage_key,
      imageIdentity: verified.imageIdentity,
      startedAt: now,
      lastActivityAt: now,
      manifestRequests: 1,
      chunkRequests: 0,
      chunksServed: 0,
      bytesServed: 0,
      servedOffsets: new Map()
    };
    sessions.set(roomKey, session);
    createdSession = true;
  }

  const published = await otaPublisher.publishOtaManifest(boardId, verified.manifestBuffer);
  if (!published) {
    if (createdSession && sessions.get(roomKey) === session) sessions.delete(roomKey);
    return finish({ answered: false, reason: 'mqtt-unavailable', sessionId: session.id });
  }
  if (sessions.get(roomKey) !== session) {
    return finish({ answered: false, reason: 'session-replaced', sessionId: session.id });
  }

  if (createdSession) {
    updateObservation(roomKey, {
      lastSkip: null,
      lastServed: {
        releaseId: session.releaseId,
        version_packed: session.version_packed,
        version: session.version,
        slot: slotToLabel(session.slot),
        servedAt: new Date(now).toISOString(),
        lastChunkAt: null,
        sessionId: session.id,
        chunksServed: 0,
        bytesServed: 0,
        fullyServed: false,
        completed: false
      }
    });
  }

  logger.info(reused ? 'OTA manifest re-sent for active session' : 'OTA manifest served', {
    roomId: roomKey,
    boardId,
    sessionId: session.id,
    slot: frame.slotLabel,
    version: session.version,
    hwRev: frame.hwRev
  });

  return finish({
    answered: true,
    sessionId: session.id,
    reused,
    releaseId: session.releaseId,
    versionPacked: session.version_packed
  });
}

async function handleChunkRequest({ roomId, boardId, frame }) {
  const roomKey = String(roomId);
  const now = Date.now();
  await ensureStateLoaded();
  await pruneExpiredSessions(now);
  const finish = (result) => persistRoomState(roomKey).then(() => result);

  updateObservation(roomKey, {
    lastRequest: {
      type: 'chunk',
      boardId,
      hw_rev: frame.hwRev,
      slot: frame.slotLabel,
      offset: frame.offset,
      max_len: frame.maxLen,
      at: new Date(now).toISOString()
    }
  });

  const session = sessions.get(roomKey);
  if (!session) {
    return finish({ answered: false, reason: 'no-session' });
  }
  if (session.hw_rev !== frame.hwRev || session.slot !== frame.slot) {
    return finish({ answered: false, reason: 'session-mismatch' });
  }
  if (frame.maxLen <= 0 || frame.offset >= session.size) {
    return finish({ answered: false, reason: 'out-of-range' });
  }

  const remaining = session.size - frame.offset;
  const length = Math.min(frame.maxLen, MAX_CHUNK_BYTES, remaining);
  if (length <= 0) {
    return finish({ answered: false, reason: 'empty-chunk' });
  }

  let imageChunk;
  try {
    imageChunk = await readReleaseImageChunk(session.storageKey, {
      offset: frame.offset,
      length,
      expectedIdentity: session.imageIdentity
    });
  } catch (error) {
    if (sessions.get(roomKey) === session) sessions.delete(roomKey);
    logger.error('Refusing OTA chunk from changed or unreadable release', {
      roomId: roomKey,
      boardId: boardId || session.boardId,
      releaseId: session.releaseId,
      sessionId: session.id,
      error: error.message
    });
    updateObservation(roomKey, {
      lastError: {
        code: error.code || 'OTA_RELEASE_CORRUPTED',
        message: error.message,
        releaseId: session.releaseId,
        at: new Date(now).toISOString()
      }
    });
    return finish({ answered: false, reason: 'release-corrupted' });
  }
  if (sessions.get(roomKey) !== session) {
    return finish({ answered: false, reason: 'session-replaced' });
  }

  const payload = buildChunkPayload(frame.offset, imageChunk);
  const published = await otaPublisher.publishOtaChunk(boardId || session.boardId, payload);
  if (!published) {
    return finish({ answered: false, reason: 'mqtt-unavailable' });
  }
  if (sessions.get(roomKey) !== session) {
    return finish({ answered: false, reason: 'session-replaced' });
  }

  session.boardId = boardId || session.boardId;
  session.lastActivityAt = now;
  session.chunkRequests += 1;
  session.chunksServed += 1;
  const previousLength = session.servedOffsets.get(frame.offset) || 0;
  if (!session.servedOffsets.has(frame.offset) || previousLength !== length) {
    session.servedOffsets.set(frame.offset, length);
    let total = 0;
    for (const servedLength of session.servedOffsets.values()) total += servedLength;
    session.bytesServed = total;
  }
  session.lastServedOffset = frame.offset;

  const current = getObservation(roomKey);
  const priorServed = (current && current.lastServed) || {};
  updateObservation(roomKey, {
    lastServed: {
      ...priorServed,
      releaseId: session.releaseId,
      version_packed: session.version_packed,
      version: session.version,
      slot: slotToLabel(session.slot),
      sessionId: session.id,
      servedAt: priorServed.servedAt || new Date(session.startedAt).toISOString(),
      lastChunkAt: new Date(now).toISOString(),
      chunksServed: session.chunksServed,
      bytesServed: session.bytesServed,
      fullyServed: session.bytesServed >= session.size,
      completed: Boolean(priorServed.completed)
    }
  });

  return finish({
    answered: true,
    sessionId: session.id,
    offset: frame.offset,
    length,
    bytesServed: session.bytesServed,
    fullyServed: session.bytesServed >= session.size
  });
}

async function handleDiag({ roomId, boardId, payload }) {
  const roomKey = String(roomId);
  const now = Date.now();
  await ensureStateLoaded();
  await pruneExpiredSessions(now);
  await pruneExpiredPendingTriggers(now);

  // diag is published right after a successful room authentication; mark the
  // board online in runtime state even if the auth event was handled before a
  // restart and is no longer in memory.
  if (boardId) {
    if (!roomEspConnections.has(roomKey)) roomEspConnections.set(roomKey, new Set());
    roomEspConnections.get(roomKey).add(boardId);
  }

  const diag = payload && typeof payload === 'object' ? payload : {};
  const fwRaw = diag.fw === undefined || diag.fw === null ? null : String(diag.fw);
  const fwPacked = fwRaw ? parseVersionString(fwRaw) : null;
  const slotRaw = diag.slot === undefined || diag.slot === null
    ? null
    : String(diag.slot).toUpperCase();

  const observation = getObservation(roomKey) || {};
  let completion = null;

  if (
    observation.lastServed
    && !observation.lastServed.completed
    && fwPacked !== null
    && fwPacked === Number(observation.lastServed.version_packed)
    && slotRaw
    && slotRaw === observation.lastServed.slot
  ) {
    completion = {
      releaseId: observation.lastServed.releaseId,
      version_packed: observation.lastServed.version_packed,
      version: observation.lastServed.version,
      servedSlot: observation.lastServed.slot,
      reportedFw: fwRaw,
      reportedSlot: slotRaw,
      sessionId: observation.lastServed.sessionId || null,
      completedAt: new Date(now).toISOString()
    };
  }

  const patch = {
    lastDiag: {
      boardId,
      fw: fwRaw,
      fw_packed: fwPacked,
      slot: slotRaw,
      hw: diag.hw === undefined ? null : diag.hw,
      reset: diag.reset === undefined ? null : diag.reset,
      ota: diag.ota === undefined ? null : diag.ota,
      receivedAt: new Date(now).toISOString()
    }
  };
  if (completion) {
    patch.lastCompletion = completion;
    patch.lastServed = {
      ...observation.lastServed,
      completed: true,
      completedAt: completion.completedAt
    };
  }
  updateObservation(roomKey, patch);

  // Repeated non-completion diag messages must not destroy an active
  // transfer. Only an observed matching completion clears the session; stale
  // sessions are otherwise removed by idle timeout or replacement on the next
  // manifest request.
  const clearedSession = completion ? sessions.delete(roomKey) : false;

  let pendingTriggerId = null;
  let pendingChanged = false;
  const pending = pendingTriggers.get(roomKey);
  if (pending) {
    const published = await otaPublisher.publishOtaCheck(boardId, '1');
    if (published) {
      pendingTriggers.delete(roomKey);
      pendingChanged = true;
      recentTriggers.set(roomKey, { triggerId: pending.triggerId, at: now, online: true });
      updateObservation(roomKey, {
        lastTrigger: {
          triggerId: pending.triggerId,
          at: new Date(now).toISOString(),
          online: true,
          published: true,
          source: 'diag'
        }
      });
      pendingTriggerId = pending.triggerId;
    } else {
      logger.error('Could not publish pending OTA check after diag', {
        roomId: roomKey,
        boardId,
        triggerId: pending.triggerId
      });
    }
  }

  if (completion) {
    logger.info('OTA completion observed from diag', {
      roomId: roomKey,
      boardId,
      version: completion.version,
      reportedFw: completion.reportedFw,
      reportedSlot: completion.reportedSlot
    });
  }

  if (pendingChanged) await persistPendingTrigger(roomKey);
  await persistRoomState(roomKey);

  return {
    roomId: roomKey,
    boardId,
    completion,
    clearedSession,
    pendingTriggerId
  };
}

async function handleOtaRequest({ roomId, boardId, rawMessage }) {
  const frame = parseRequestFrame(rawMessage);
  if (!frame.valid) {
    logger.debug('Ignoring malformed OTA request frame', {
      roomId,
      boardId,
      reason: frame.reason,
      length: Buffer.isBuffer(rawMessage) ? rawMessage.length : null
    });
    return { answered: false, reason: `malformed:${frame.reason}` };
  }
  if (frame.type === REQUEST_TYPE_MANIFEST) {
    return handleManifestRequest({ roomId, boardId, frame });
  }
  return handleChunkRequest({ roomId, boardId, frame });
}

// ── Admin trigger / status ───────────────────────────────────────────────────

async function triggerRooms({ roomIds, requestedBy = null }) {
  if (!Array.isArray(roomIds) || roomIds.length === 0) {
    throw new OtaServiceError('Provide at least one room id to trigger', 400, 'OTA_TRIGGER_INVALID');
  }
  if (roomIds.length > MAX_TRIGGER_BATCH) {
    throw new OtaServiceError(
      `At most ${MAX_TRIGGER_BATCH} rooms can be triggered at once`,
      400,
      'OTA_TRIGGER_INVALID'
    );
  }

  const uniqueRoomIds = [];
  for (const rawId of roomIds) {
    const id = String(rawId || '').trim();
    if (!OBJECT_ID_PATTERN.test(id)) {
      throw new OtaServiceError(`Invalid room id "${rawId}"`, 400, 'OTA_TRIGGER_INVALID');
    }
    if (!uniqueRoomIds.includes(id)) uniqueRoomIds.push(id);
  }

  const now = Date.now();
  await ensureStateLoaded();
  await pruneExpiredSessions(now);
  await pruneExpiredPendingTriggers(now);

  const rooms = await Room.find({ _id: { $in: uniqueRoomIds } })
    .select('_id esp_id')
    .lean();
  const roomMap = new Map(rooms.map((room) => [String(room._id), room]));
  const cooldownMs = getTriggerCooldownMs();
  const results = [];

  for (const roomId of uniqueRoomIds) {
    const room = roomMap.get(roomId);
    if (!room) {
      results.push({ roomId, status: 'not_found' });
      continue;
    }
    const boardId = room.esp_id || `esp_${room._id}`;
    const online = isBoardOnline(roomId);
    const recent = recentTriggers.get(roomId);

    if (recent && now - recent.at < cooldownMs) {
      results.push({
        roomId,
        boardId,
        status: 'reused',
        triggerId: recent.triggerId,
        online,
        published: false,
        cooldownRemainingMs: cooldownMs - (now - recent.at)
      });
      continue;
    }

    if (online) {
      const triggerId = nextTriggerId(now);
      const published = await otaPublisher.publishOtaCheck(boardId, '1');
      if (!published) {
        const at = new Date(now).toISOString();
        logger.warn('OTA trigger publish was not confirmed by the broker', {
          roomId,
          boardId,
          triggerId
        });
        updateObservation(roomId, {
          lastTrigger: {
            triggerId,
            at,
            online: true,
            published: false,
            status: 'mqtt_unavailable',
            source: 'admin',
            requestedBy: requestedBy ? String(requestedBy) : null
          },
          lastError: {
            code: 'OTA_MQTT_UNAVAILABLE',
            message: 'MQTT broker did not confirm the OTA check publish',
            at
          }
        });
        await persistRoomState(roomId);
        results.push({
          roomId,
          boardId,
          status: 'mqtt_unavailable',
          triggerId,
          online: true,
          published: false
        });
        continue;
      }
      pendingTriggers.delete(roomId);
      recentTriggers.set(roomId, { triggerId, at: now, online: true });
      updateObservation(roomId, {
        lastTrigger: {
          triggerId,
          at: new Date(now).toISOString(),
          online: true,
          published: true,
          source: 'admin',
          requestedBy: requestedBy ? String(requestedBy) : null
        },
        lastError: null
      });
      await persistPendingTrigger(roomId);
      await persistRoomState(roomId);
      results.push({
        roomId,
        boardId,
        status: 'triggered',
        triggerId,
        online: true,
        published: true
      });
      continue;
    }

    const existingPending = pendingTriggers.get(roomId);
    if (existingPending) {
      recentTriggers.set(roomId, {
        triggerId: existingPending.triggerId,
        at: now,
        online: false
      });
      await persistRoomState(roomId);
      results.push({
        roomId,
        boardId,
        status: 'pending',
        triggerId: existingPending.triggerId,
        online: false,
        published: false,
        reused: true
      });
      continue;
    }

    const triggerId = nextTriggerId(now);
    const pending = {
      triggerId,
      roomId,
      boardId,
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + getPendingTriggerTtlMs()).toISOString(),
      requestedBy: requestedBy ? String(requestedBy) : null
    };
    pendingTriggers.set(roomId, pending);
    recentTriggers.set(roomId, { triggerId, at: now, online: false });
    updateObservation(roomId, {
      lastTrigger: {
        triggerId,
        at: pending.createdAt,
        online: false,
        published: false,
        pending: true,
        source: 'admin',
        requestedBy: pending.requestedBy
      }
    });
    await persistPendingTrigger(roomId);
    await persistRoomState(roomId);
    results.push({
      roomId,
      boardId,
      status: 'pending',
      triggerId,
      online: false,
      published: false,
      expiresAt: pending.expiresAt
    });
  }

  return results;
}

async function getOtaStatus({ roomId } = {}) {
  const now = Date.now();
  await ensureStateLoaded();
  await pruneExpiredSessions(now);
  await pruneExpiredPendingTriggers(now);
  const filterRoom = roomId !== undefined && roomId !== null && roomId !== ''
    ? String(roomId)
    : null;

  const sessionList = [];
  for (const session of sessions.values()) {
    if (filterRoom && session.roomId !== filterRoom) continue;
    sessionList.push(sessionSummary(session));
  }

  const pendingList = [];
  for (const pending of pendingTriggers.values()) {
    if (filterRoom && String(pending.roomId) !== filterRoom) continue;
    pendingList.push(pending);
  }

  const recentList = [];
  for (const [id, recent] of recentTriggers.entries()) {
    if (filterRoom && id !== filterRoom) continue;
    recentList.push({
      roomId: id,
      triggerId: recent.triggerId,
      at: new Date(recent.at).toISOString(),
      online: recent.online
    });
  }

  const observationList = [];
  for (const [id, observation] of observations.entries()) {
    if (filterRoom && id !== filterRoom) continue;
    observationList.push({
      roomId: id,
      online: isBoardOnline(id),
      ...observation
    });
  }

  const releases = await OtaRelease.find({})
    .sort({ hw_rev: 1, slot: 1, version_packed: -1, createdAt: -1 })
    .lean();
  const latestByPair = new Map();
  for (const release of releases) {
    const key = `${release.hw_rev}:${release.slot}`;
    if (!latestByPair.has(key)) latestByPair.set(key, releaseToJson(release));
  }

  return {
    generatedAt: new Date().toISOString(),
    roomId: filterRoom,
    sessions: sessionList,
    pendingTriggers: pendingList,
    recentTriggers: recentList,
    observations: observationList,
    latestReleases: Array.from(latestByPair.values()),
    limits: {
      maxImageSize: MAX_IMAGE_SIZE,
      maxChunkBytes: MAX_CHUNK_BYTES,
      supportedHwRev: SUPPORTED_HW_REV,
      sessionIdleTimeoutMs: getSessionIdleTimeoutMs(),
      triggerCooldownMs: getTriggerCooldownMs(),
      pendingTriggerTtlMs: getPendingTriggerTtlMs()
    }
  };
}

module.exports = {
  OtaServiceError,
  DEFAULT_SESSION_IDLE_TIMEOUT_MS,
  DEFAULT_TRIGGER_COOLDOWN_MS,
  DEFAULT_PENDING_TRIGGER_TTL_MS,
  getSessionIdleTimeoutMs,
  getTriggerCooldownMs,
  getPendingTriggerTtlMs,
  uploadRelease,
  listReleases,
  getReleaseById,
  deleteRelease,
  selectLatestRelease,
  handleOtaRequest,
  handleManifestRequest,
  handleChunkRequest,
  handleDiag,
  triggerRooms,
  getOtaStatus,
  isBoardOnline,
  pruneExpiredSessions,
  pruneExpiredPendingTriggers,
  resetOtaState,
  reloadOtaState,
  releaseToJson
};
