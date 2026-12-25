/**
 * Atomic filesystem storage for OTA release artifacts.
 *
 * Layout under the configured releases root:
 *   <storage_key>/image.bin
 *   <storage_key>/manifest.bin
 *   <storage_key>/release.json
 *
 * A release is staged in a hidden temporary directory and moved into place
 * with a single rename before its MongoDB metadata is inserted. Serving always
 * reads and re-verifies the stored manifest and image; a tampered or truncated
 * file is never handed to a board.
 *
 * @module services/otaStorage
 */

'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  MANIFEST_LEN,
  MAX_IMAGE_SIZE,
  parseManifest
} = require('./otaProtocol');

const STORAGE_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

class OtaStorageError extends Error {
  constructor(message, code = 'OTA_STORAGE_ERROR') {
    super(message);
    this.name = 'OtaStorageError';
    this.code = code;
  }
}

function getReleasesRoot() {
  return path.resolve(process.env.OTA_RELEASES_DIR || path.join(process.cwd(), 'ota-releases'));
}

function ensureReleasesRoot() {
  const root = getReleasesRoot();
  fs.mkdirSync(root, { recursive: true, mode: 0o750 });
  return root;
}

function sha256Hex(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function resolveReleaseDir(storageKey) {
  if (typeof storageKey !== 'string' || !STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new OtaStorageError('Invalid OTA storage key', 'OTA_STORAGE_INVALID_KEY');
  }
  const root = getReleasesRoot();
  const dir = path.resolve(root, storageKey);
  if (dir !== root && !dir.startsWith(`${root}${path.sep}`)) {
    throw new OtaStorageError('OTA storage key escapes the releases directory', 'OTA_STORAGE_INVALID_KEY');
  }
  return { root, dir };
}

function writeFileSynced(filePath, data, mode = 0o640) {
  const fd = fs.openSync(filePath, 'w', mode);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(filePath, mode);
}

/**
 * Atomically persist the image, manifest and canonical metadata for a release.
 * @param {{storageKey: string, image: Buffer, manifest: Buffer, metadata: object}} input
 * @returns {Promise<{storageKey: string, dir: string}>}
 */
async function writeReleaseFiles({ storageKey, image, manifest, metadata }) {
  if (typeof storageKey !== 'string' || !STORAGE_KEY_PATTERN.test(storageKey)) {
    throw new OtaStorageError('Invalid OTA storage key', 'OTA_STORAGE_INVALID_KEY');
  }
  const root = ensureReleasesRoot();
  const finalDir = path.join(root, storageKey);
  if (fs.existsSync(finalDir)) {
    throw new OtaStorageError('OTA release directory already exists', 'OTA_STORAGE_CONFLICT');
  }

  const tmpDir = path.join(
    root,
    `.tmp-${storageKey}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
  );
  fs.mkdirSync(tmpDir, { mode: 0o750 });

  try {
    writeFileSynced(path.join(tmpDir, 'image.bin'), image);
    writeFileSynced(path.join(tmpDir, 'manifest.bin'), manifest);
    writeFileSynced(
      path.join(tmpDir, 'release.json'),
      `${JSON.stringify(metadata, null, 2)}\n`,
      0o640
    );
    fs.renameSync(tmpDir, finalDir);
    return { storageKey, dir: finalDir };
  } catch (error) {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
    throw error;
  }
}

async function removeReleaseFiles(storageKey) {
  let resolved;
  try {
    resolved = resolveReleaseDir(storageKey);
  } catch {
    return false;
  }
  try {
    await fs.promises.rm(resolved.dir, { recursive: true, force: true });
    return true;
  } catch {
    return false;
  }
}

/**
 * Read the release manifest bytes and image bytes from disk.
 * @param {string} storageKey
 * @returns {Promise<{manifestBuffer: Buffer, imageBuffer: Buffer}>}
 */
async function readReleaseFiles(storageKey) {
  const { dir } = resolveReleaseDir(storageKey);
  let manifestBuffer;
  let imageBuffer;
  try {
    manifestBuffer = await fs.promises.readFile(path.join(dir, 'manifest.bin'));
    imageBuffer = await fs.promises.readFile(path.join(dir, 'image.bin'));
  } catch (error) {
    throw new OtaStorageError(`OTA release files are unreadable: ${error.message}`, 'OTA_RELEASE_CORRUPTED');
  }
  return { manifestBuffer, imageBuffer };
}

/**
 * Load a release's files and verify them against both the stored database
 * metadata and the manifest/image contents. Throws OTA_RELEASE_CORRUPTED on
 * any mismatch, missing file or hash failure.
 * @param {object} release release document or lean object
 * @returns {Promise<{manifest: object, manifestBuffer: Buffer, imageBuffer: Buffer}>}
 */
async function loadVerifiedRelease(release) {
  if (!release || !release.storage_key) {
    throw new OtaStorageError('OTA release has no storage key', 'OTA_RELEASE_CORRUPTED');
  }
  const { manifestBuffer, imageBuffer } = await readReleaseFiles(release.storage_key);

  if (manifestBuffer.length !== MANIFEST_LEN) {
    throw new OtaStorageError('Stored OTA manifest is not 120 bytes', 'OTA_RELEASE_CORRUPTED');
  }
  if (release.manifest_sha256 && sha256Hex(manifestBuffer) !== release.manifest_sha256) {
    throw new OtaStorageError('Stored OTA manifest no longer matches its recorded digest', 'OTA_RELEASE_CORRUPTED');
  }

  const manifest = parseManifest(manifestBuffer);
  if (!manifest.valid) {
    throw new OtaStorageError(`Stored OTA manifest is invalid: ${manifest.reason}`, 'OTA_RELEASE_CORRUPTED');
  }

  if (
    manifest.keyId !== Number(release.key_id)
    || manifest.hwRev !== Number(release.hw_rev)
    || manifest.flags !== Number(release.flags || 0)
    || manifest.versionPacked !== Number(release.version_packed)
    || manifest.size !== Number(release.size)
    || manifest.sha256Hex !== release.sha256
  ) {
    throw new OtaStorageError('Stored OTA manifest does not match release metadata', 'OTA_RELEASE_CORRUPTED');
  }

  if (
    manifest.size <= 0
    || manifest.size > MAX_IMAGE_SIZE
    || manifest.size % 4 !== 0
    || imageBuffer.length !== manifest.size
  ) {
    throw new OtaStorageError('Stored OTA image length does not match the manifest', 'OTA_RELEASE_CORRUPTED');
  }

  if (sha256Hex(imageBuffer) !== manifest.sha256Hex) {
    throw new OtaStorageError('Stored OTA image no longer matches its manifest SHA-256', 'OTA_RELEASE_CORRUPTED');
  }

  return { manifest, manifestBuffer, imageBuffer };
}

module.exports = {
  OtaStorageError,
  getReleasesRoot,
  ensureReleasesRoot,
  sha256Hex,
  writeReleaseFiles,
  removeReleaseFiles,
  readReleaseFiles,
  loadVerifiedRelease
};
