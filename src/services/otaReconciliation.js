/**
 * OTA release database-vs-volume reconciliation.
 *
 * The release metadata lives in MongoDB while the actual firmware image and
 * signed manifest live on the persistent OTA releases volume. A restore that
 * contains the database but not the volume (or the other way around) leaves
 * releases that silently fail to serve. This check runs at startup and
 * periodically, persists a visible alert, and notifies an optional webhook,
 * so the mismatch is shown in the admin OTA page instead of only logged.
 *
 * @module services/otaReconciliation
 */

'use strict';

const fs = require('fs');
const path = require('path');

const OtaRelease = require('../models/OtaRelease');
const OtaAlert = require('../models/OtaAlert');
const logger = require('../config/logger');
const { MANIFEST_LEN } = require('./otaProtocol');
const { getReleasesRoot, sha256Hex } = require('./otaStorage');

const MISMATCH_ALERT_KEY = 'ota-storage-mismatch';
const TEMP_DIR_PATTERN = /^\./;

function readFileOrNull(filePath) {
  try {
    return fs.readFileSync(filePath);
  } catch {
    return null;
  }
}

/**
 * Reconcile MongoDB release metadata against files on disk.
 * @param {{notify?: boolean}} options
 * @returns {Promise<{ok: boolean, alert: object|null, mismatches: Array<object>}>}
 */
async function reconcileOtaStorage({ notify = true } = {}) {
  const root = getReleasesRoot();
  const mismatches = [];
  let releaseDocs = [];

  try {
    releaseDocs = await OtaRelease.find({}).lean();
  } catch (error) {
    mismatches.push({
      kind: 'release_query_failed',
      message: `Could not read OTA release metadata: ${error.message}`,
      path: null
    });
  }

  const knownKeys = new Set();
  for (const release of releaseDocs) {
    const storageKey = String(release.storage_key || '');
    knownKeys.add(storageKey);
    const dir = path.join(root, storageKey);
    const manifestPath = path.join(dir, 'manifest.bin');
    const imagePath = path.join(dir, 'image.bin');

    let dirOk = true;
    try {
      if (!fs.statSync(dir).isDirectory()) dirOk = false;
    } catch {
      dirOk = false;
    }

    if (!dirOk) {
      mismatches.push({
        kind: 'release_files_missing',
        storage_key: storageKey,
        releaseId: String(release._id),
        version: release.version,
        message: `Release ${release.version} (${storageKey}) exists in MongoDB but its files are missing from the OTA volume`
      });
      continue;
    }

    const manifestBuffer = readFileOrNull(manifestPath);
    if (!manifestBuffer || manifestBuffer.length !== MANIFEST_LEN) {
      mismatches.push({
        kind: 'release_manifest_missing_or_corrupt',
        storage_key: storageKey,
        releaseId: String(release._id),
        version: release.version,
        message: `Release ${release.version} (${storageKey}) has a missing or corrupt manifest on the OTA volume`
      });
      continue;
    }
    if (release.manifest_sha256 && sha256Hex(manifestBuffer) !== release.manifest_sha256) {
      mismatches.push({
        kind: 'release_manifest_hash_mismatch',
        storage_key: storageKey,
        releaseId: String(release._id),
        version: release.version,
        message: `Release ${release.version} (${storageKey}) manifest hash does not match the database metadata`
      });
      continue;
    }

    let imageStat = null;
    try {
      imageStat = fs.statSync(imagePath);
    } catch {
      imageStat = null;
    }
    if (!imageStat || !imageStat.isFile()) {
      mismatches.push({
        kind: 'release_image_missing',
        storage_key: storageKey,
        releaseId: String(release._id),
        version: release.version,
        message: `Release ${release.version} (${storageKey}) is missing its firmware image on the OTA volume`
      });
      continue;
    }
    if (release.size && imageStat.size !== release.size) {
      mismatches.push({
        kind: 'release_image_size_mismatch',
        storage_key: storageKey,
        releaseId: String(release._id),
        version: release.version,
        expected: release.size,
        actual: imageStat.size,
        message: `Release ${release.version} (${storageKey}) image size on the OTA volume does not match the database metadata`
      });
    }
  }

  const volumeDirs = [];
  try {
    if (fs.existsSync(root)) {
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (entry.isDirectory() && !TEMP_DIR_PATTERN.test(entry.name)) {
          volumeDirs.push(entry.name);
        }
      }
    } else {
      mismatches.push({
        kind: 'releases_root_missing',
        message: 'OTA releases volume directory does not exist',
        path: root
      });
    }
  } catch (error) {
    mismatches.push({
      kind: 'releases_root_unreadable',
      message: `OTA releases directory is unreadable: ${error.message}`,
      path: root
    });
  }

  const orphanDirs = volumeDirs.filter((name) => !knownKeys.has(name));
  for (const name of orphanDirs) {
    mismatches.push({
      kind: 'orphan_release_files',
      storage_key: name,
      message: `OTA volume directory ${name} has no matching release record in MongoDB`
    });
  }

  const now = new Date();
  if (mismatches.length > 0) {
    const summary = mismatches.slice(0, 8).map((item) => item.message).join('; ');
    const alert = await OtaAlert.findOneAndUpdate(
      { key: MISMATCH_ALERT_KEY },
      {
        $set: {
          key: MISMATCH_ALERT_KEY,
          type: 'ota_storage_mismatch',
          active: true,
          message: `${mismatches.length} OTA storage mismatch(es) detected: ${summary}`,
          details: { mismatches, checkedAt: now.toISOString() },
          detectedAt: now,
          resolvedAt: null
        }
      },
      { upsert: true, new: true }
    ).lean();
    logger.error('OTA storage reconciliation found mismatches', {
      count: mismatches.length,
      mismatches: mismatches.map((item) => ({ kind: item.kind, storage_key: item.storage_key || null }))
    });
    if (notify) await notifyAlert(alert).catch(() => {});
    return { ok: false, alert, mismatches };
  }

  const previous = await OtaAlert.findOne({ key: MISMATCH_ALERT_KEY }).lean();
  let alert = null;
  if (previous && previous.active) {
    alert = await OtaAlert.findOneAndUpdate(
      { key: MISMATCH_ALERT_KEY },
      {
        $set: {
          active: false,
          message: 'OTA storage matches MongoDB metadata',
          details: { mismatches: [], checkedAt: now.toISOString() },
          resolvedAt: now
        }
      },
      { new: true }
    ).lean();
  } else if (previous) {
    alert = previous;
  } else {
    alert = await OtaAlert.findOneAndUpdate(
      { key: MISMATCH_ALERT_KEY },
      {
        $set: {
          key: MISMATCH_ALERT_KEY,
          type: 'ota_storage_mismatch',
          active: false,
          message: 'OTA storage matches MongoDB metadata',
          details: { mismatches: [], checkedAt: now.toISOString() },
          resolvedAt: now
        }
      },
      { upsert: true, new: true }
    ).lean();
  }

  return { ok: true, alert, mismatches: [] };
}

/**
 * Send an optional webhook notification. Failure to notify never makes the
 * reconciliation itself fail; the persisted alert is the source of truth.
 */
async function notifyAlert(alert) {
  const url = process.env.OTA_ALERT_WEBHOOK_URL || process.env.ALERT_WEBHOOK_URL;
  if (!url) return false;
  if (typeof fetch !== 'function') return false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  if (typeof timer.unref === 'function') timer.unref();
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        source: 'contech-ota-reconciliation',
        alert: {
          key: alert.key,
          type: alert.type,
          active: alert.active,
          message: alert.message,
          detectedAt: alert.detectedAt
        }
      }),
      signal: controller.signal
    });
    return response.ok;
  } catch (error) {
    logger.warn('OTA alert webhook notification failed', { error: error.message });
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function listActiveAlerts() {
  try {
    return await OtaAlert.find({ active: true }).sort({ detectedAt: -1 }).lean();
  } catch (error) {
    return [];
  }
}

module.exports = {
  MISMATCH_ALERT_KEY,
  reconcileOtaStorage,
  listActiveAlerts
};
