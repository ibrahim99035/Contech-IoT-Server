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

function imageIdentityFromStats(stats) {
  return {
    size: Number(stats.size),
    mtimeNs: String(stats.mtimeNs),
    ctimeNs: String(stats.ctimeNs),
    ino: String(stats.ino),
    dev: String(stats.dev)
  };
}

function sameImageIdentity(left, right) {
  return Boolean(
    left
      && right
      && left.size === right.size
      && left.mtimeNs === right.mtimeNs
      && left.ctimeNs === right.ctimeNs
      && left.ino === right.ino
      && left.dev === right.dev
  );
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

/**
 * Atomically replace only the signed manifest and metadata of an existing
 * release, leaving the verified firmware image and its file identity intact.
 * @param {{storageKey: string, manifest: Buffer, metadata: object}} input
 */
async function replaceStoredManifest({ storageKey, manifest, metadata }) {
  const { dir } = resolveReleaseDir(storageKey);
  const manifestPath = path.join(dir, 'manifest.bin');
  const metadataPath = path.join(dir, 'release.json');
  const manifestTmp = path.join(dir, `.manifest-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  const metadataTmp = path.join(dir, `.release-${process.pid}-${crypto.randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSynced(manifestTmp, manifest);
    writeFileSynced(metadataTmp, `${JSON.stringify(metadata, null, 2)}\n`);
    fs.renameSync(manifestTmp, manifestPath);
    fs.renameSync(metadataTmp, metadataPath);
    return true;
  } catch (error) {
    try { fs.rmSync(manifestTmp, { force: true }); } catch { /* ignore */ }
    try { fs.rmSync(metadataTmp, { force: true }); } catch { /* ignore */ }
    throw new OtaStorageError(
      `Could not replace OTA release manifest: ${error.message}`,
      'OTA_RELEASE_STORAGE_FAILED'
    );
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
 *
 * The image buffer is temporary verification data only; callers must keep the
 * returned `imageIdentity` and read chunks from disk with
 * `readReleaseImageChunk` instead of retaining the full image in memory.
 * @param {object} release release document or lean object
 * @returns {Promise<{manifest: object, manifestBuffer: Buffer, imageBuffer: Buffer, imageIdentity: object}>}
 */
async function loadVerifiedRelease(release) {
  if (!release || !release.storage_key) {
    throw new OtaStorageError('OTA release has no storage key', 'OTA_RELEASE_CORRUPTED');
  }
  const { dir } = resolveReleaseDir(release.storage_key);
  let manifestBuffer;
  try {
    manifestBuffer = await fs.promises.readFile(path.join(dir, 'manifest.bin'));
  } catch (error) {
    throw new OtaStorageError(`OTA release manifest is unreadable: ${error.message}`, 'OTA_RELEASE_CORRUPTED');
  }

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
  ) {
    throw new OtaStorageError('Stored OTA image length does not match the manifest', 'OTA_RELEASE_CORRUPTED');
  }

  let handle = null;
  let imageBuffer;
  let imageIdentity;
  try {
    handle = await fs.promises.open(path.join(dir, 'image.bin'), 'r');
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile() || Number(stats.size) !== manifest.size) {
      throw new OtaStorageError('Stored OTA image length does not match the manifest', 'OTA_RELEASE_CORRUPTED');
    }
    imageIdentity = imageIdentityFromStats(stats);
    imageBuffer = await handle.readFile();
  } catch (error) {
    if (error instanceof OtaStorageError) throw error;
    throw new OtaStorageError(`OTA release image is unreadable: ${error.message}`, 'OTA_RELEASE_CORRUPTED');
  } finally {
    if (handle) await handle.close().catch(() => {});
  }

  if (imageBuffer.length !== manifest.size) {
    throw new OtaStorageError('Stored OTA image length does not match the manifest', 'OTA_RELEASE_CORRUPTED');
  }

  if (sha256Hex(imageBuffer) !== manifest.sha256Hex) {
    throw new OtaStorageError('Stored OTA image no longer matches its manifest SHA-256', 'OTA_RELEASE_CORRUPTED');
  }

  return { manifest, manifestBuffer, imageBuffer, imageIdentity };
}

/**
 * Read one image range from disk for an active transfer session. The file's
 * stat identity must match the identity captured when the release was
 * verified, so a tampered/replaced/unreadable file is refused mid-transfer.
 * @param {string} storageKey
 * @param {{offset: number, length: number, expectedIdentity: object}} input
 * @returns {Promise<Buffer>}
 */
async function readReleaseImageChunk(storageKey, { offset, length, expectedIdentity }) {
  if (
    !Number.isInteger(offset)
    || offset < 0
    || !Number.isInteger(length)
    || length <= 0
    || !expectedIdentity
  ) {
    throw new OtaStorageError('Invalid OTA image chunk request', 'OTA_RELEASE_CORRUPTED');
  }
  const { dir } = resolveReleaseDir(storageKey);
  let handle = null;
  try {
    handle = await fs.promises.open(path.join(dir, 'image.bin'), 'r');
    const stats = await handle.stat({ bigint: true });
    if (!stats.isFile()) {
      throw new OtaStorageError('Stored OTA image is not a regular file', 'OTA_RELEASE_CORRUPTED');
    }
    const identity = imageIdentityFromStats(stats);
    if (!sameImageIdentity(identity, expectedIdentity)) {
      throw new OtaStorageError('Stored OTA image changed during transfer', 'OTA_RELEASE_CORRUPTED');
    }
    if (offset + length > identity.size) {
      throw new OtaStorageError('OTA chunk range is outside the stored image', 'OTA_RELEASE_CORRUPTED');
    }
    const buffer = Buffer.alloc(length);
    let total = 0;
    while (total < length) {
      const { bytesRead } = await handle.read(buffer, total, length - total, offset + total);
      if (bytesRead <= 0) break;
      total += bytesRead;
    }
    if (total !== length) {
      throw new OtaStorageError('Stored OTA image is truncated', 'OTA_RELEASE_CORRUPTED');
    }
    return buffer;
  } catch (error) {
    if (error instanceof OtaStorageError) throw error;
    throw new OtaStorageError(`OTA release image is unreadable: ${error.message}`, 'OTA_RELEASE_CORRUPTED');
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

module.exports = {
  OtaStorageError,
  getReleasesRoot,
  ensureReleasesRoot,
  sha256Hex,
  writeReleaseFiles,
  replaceStoredManifest,
  removeReleaseFiles,
  readReleaseFiles,
  loadVerifiedRelease,
  readReleaseImageChunk
};
