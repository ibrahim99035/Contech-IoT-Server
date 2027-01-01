/**
 * Server-side handler for the AdminJS OTA page.
 *
 * AdminJS mounts this behind its session-authenticated router, but the page API
 * has no bearer token available, so the handler calls the OTA service directly
 * instead of going through the admin-only REST controllers. Authorization is
 * re-checked against the User collection on every request so a password change,
 * role change, or deactivation applies to existing AdminJS sessions too.
 *
 * @module admin/otaPageHandler
 */

'use strict';

const fs = require('fs/promises');
const mongoose = require('mongoose');

const User = require('../models/User');
const otaService = require('../services/otaService');
const { reconcileOtaStorage } = require('../services/otaReconciliation');
const logger = require('../config/logger');

const UPLOAD_FIELDS = ['bin', 'manifest', 'json'];

const hasOwn = (object, field) => Boolean(object && Object.prototype.hasOwnProperty.call(object, field));

function getField(request, name) {
  const fields = request && request.fields;
  if (hasOwn(fields, name)) return fields[name];
  const query = request && request.query;
  if (hasOwn(query, name)) return query[name];
  const payload = request && request.payload;
  if (hasOwn(payload, name)) return payload[name];
  return undefined;
}

/**
 * Send a JSON response without returning the Express response object.
 *
 * AdminJS's express adapter calls `res.send(html)` whenever a page handler
 * resolves to a truthy value, so returning the response after writing to it
 * would attempt a second send and fail with ERR_HTTP_HEADERS_SENT.
 */
function sendJson(response, statusCode, payload) {
  if (response && typeof response.status === 'function' && typeof response.json === 'function') {
    response.status(statusCode).json(payload);
    return undefined;
  }
  return { statusCode, body: payload };
}

function sendError(response, statusCode, message, code, details) {
  const payload = { success: false, message, code };
  if (details !== undefined) payload.details = details;
  return sendJson(response, statusCode, payload);
}

async function findAdminUser(currentAdmin) {
  if (!currentAdmin) return null;

  const candidateId = currentAdmin._id || currentAdmin.id;
  let user = null;
  if (candidateId && mongoose.isValidObjectId(String(candidateId))) {
    // The session carries an explicit user id: never fall back to matching by
    // email, so a deleted/replaced account with the same email cannot inherit
    // an older session.
    user = await User.findById(String(candidateId));
    if (!user) return null;
  } else if (currentAdmin.email) {
    // Legacy AdminJS sessions created before the id was stored in the session.
    user = await User.findOne({ email: String(currentAdmin.email).toLowerCase() });
  }
  if (!user || user.active === false || user.role !== 'admin') return null;
  return user;
}

function flattenUploadEntries(rawFiles) {
  const entries = [];
  for (const [field, value] of Object.entries(rawFiles || {})) {
    if (Array.isArray(value)) {
      for (const item of value) entries.push({ field, item });
    } else {
      entries.push({ field, item: value });
    }
  }
  return entries;
}

async function cleanupUploadFiles(rawFiles) {
  const paths = [];
  for (const entry of flattenUploadEntries(rawFiles)) {
    const item = entry.item;
    if (!item || typeof item !== 'object') continue;
    const tempPath = item.path || item.filepath;
    if (typeof tempPath === 'string' && tempPath) paths.push(tempPath);
  }
  for (const tempPath of paths) {
    try {
      await fs.unlink(tempPath);
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        logger.warn('Could not remove AdminJS OTA upload temp file', { error: error.message });
      }
    }
  }
}

async function readUploadFiles(rawFiles) {
  const raw = rawFiles && typeof rawFiles === 'object' ? rawFiles : {};
  const entries = flattenUploadEntries(raw);
  const unexpected = entries.find((entry) => !UPLOAD_FIELDS.includes(entry.field));
  if (unexpected) {
    throw new otaService.OtaServiceError(
      `Unexpected OTA upload field "${unexpected.field}"`,
      400,
      'OTA_UPLOAD_INVALID'
    );
  }

  const files = [];
  for (const field of UPLOAD_FIELDS) {
    const value = raw[field];
    if (!value || Array.isArray(value) || typeof value !== 'object') {
      throw new otaService.OtaServiceError(
        `Upload requires exactly one "${field}" file`,
        400,
        'OTA_UPLOAD_INVALID'
      );
    }
    const tempPath = value.path || value.filepath;
    const originalname = value.name || value.originalFilename || '';
    if (!tempPath || !originalname) {
      throw new otaService.OtaServiceError(
        `Uploaded "${field}" file is missing its name or content`,
        400,
        'OTA_UPLOAD_INVALID'
      );
    }
    let buffer;
    try {
      buffer = await fs.readFile(tempPath);
    } catch {
      throw new otaService.OtaServiceError(
        `Could not read uploaded "${field}" file`,
        400,
        'OTA_UPLOAD_INVALID'
      );
    }
    files.push({ originalname, buffer });
  }
  return files;
}


async function readSingleUploadFile(rawFiles, field) {
  const raw = rawFiles && typeof rawFiles === 'object' ? rawFiles : {};
  const entries = flattenUploadEntries(raw);
  const unexpected = entries.find((entry) => entry.field !== field);
  if (unexpected) {
    throw new otaService.OtaServiceError(
      `Unexpected upload field "${unexpected.field}"`,
      400,
      'OTA_UPLOAD_INVALID'
    );
  }
  const value = raw[field];
  if (!value || Array.isArray(value) || typeof value !== 'object') {
    throw new otaService.OtaServiceError(
      `Upload requires a "${field}" file`,
      400,
      'OTA_UPLOAD_INVALID'
    );
  }
  const tempPath = value.path || value.filepath;
  const originalname = value.name || value.originalFilename || `${field}.manifest`;
  if (!tempPath) {
    throw new otaService.OtaServiceError(
      `Uploaded "${field}" file is missing its content`,
      400,
      'OTA_UPLOAD_INVALID'
    );
  }
  let buffer;
  try {
    buffer = await fs.readFile(tempPath);
  } catch {
    throw new otaService.OtaServiceError(
      `Could not read uploaded "${field}" file`,
      400,
      'OTA_UPLOAD_INVALID'
    );
  }
  return { originalname, buffer };
}

function parseRoomIds(raw) {
  if (raw === undefined || raw === null) return [];
  const values = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/);
  return values
    .map((value) => String(value).trim())
    .filter(Boolean);
}

async function otaPageHandler(request, response, context = {}) {
  const currentAdmin = context.currentAdmin;
  if (!currentAdmin) {
    return sendError(response, 401, 'Admin session required', 'UNAUTHORIZED');
  }

  let adminUser = null;
  try {
    adminUser = await findAdminUser(currentAdmin);
  } catch (error) {
    logger.error('Could not verify AdminJS OTA page user', { error: error && error.message });
    return sendError(response, 500, 'Internal server error', 'OTA_INTERNAL_ERROR');
  }
  if (!adminUser) {
    return sendError(response, 403, 'Admin access required', 'FORBIDDEN');
  }

  const method = String((request && request.method) || 'GET').toUpperCase();
  const fields = request && request.fields ? request.fields : {};
  const query = request && request.query ? request.query : {};
  const rawFiles = request && request.files ? request.files : {};
  const action = String(
    (hasOwn(fields, 'action') && fields.action !== undefined && fields.action !== ''
      ? fields.action
      : (hasOwn(query, 'action') ? query.action : ''))
      || (method === 'GET' ? 'list' : '')
  ).trim().toLowerCase();

  try {
    if (action === 'list') {
      if (method !== 'GET') {
        return sendError(response, 405, 'List must use GET', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const hwRev = getField(request, 'hw_rev') ?? getField(request, 'hwRev');
      const slot = getField(request, 'slot');
      const releases = await otaService.listReleases({ hwRev, slot });
      const status = await otaService.getOtaStatus({});
      return sendJson(response, 200, {
        success: true,
        data: {
          generatedAt: status.generatedAt,
          releases,
          status
        }
      });
    }

    if (action === 'status') {
      if (method !== 'GET') {
        return sendError(response, 405, 'Status must use GET', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const roomId = getField(request, 'roomId') ?? getField(request, 'room_id');
      const status = await otaService.getOtaStatus({ roomId });
      return sendJson(response, 200, { success: true, data: status });
    }

    if (action === 'upload') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Upload must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const files = await readUploadFiles(rawFiles);
      const release = await otaService.uploadRelease({ files, uploadedBy: adminUser._id });
      return sendJson(response, 201, { success: true, data: release });
    }

    if (action === 'trigger') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Trigger must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const rawRoomIds = getField(request, 'roomIds');
      const rawRoomId = getField(request, 'roomId');
      const roomIds = parseRoomIds(rawRoomIds !== undefined ? rawRoomIds : rawRoomId);
      const results = await otaService.triggerRooms({ roomIds, requestedBy: adminUser._id });
      return sendJson(response, 200, { success: true, data: { results } });
    }

    if (action === 'delete') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Delete must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const id = getField(request, 'id') ?? getField(request, 'releaseId');
      const release = await otaService.deleteRelease(id);
      return sendJson(response, 200, {
        success: true,
        message: 'OTA release deleted',
        data: release
      });
    }


    if (action === 'rollback-targets') {
      if (method !== 'GET') {
        return sendError(response, 405, 'Rollback targets must use GET', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const roomId = getField(request, 'roomId') ?? getField(request, 'room_id');
      const targets = await otaService.listRollbackTargets({ roomId });
      return sendJson(response, 200, { success: true, data: { targets } });
    }

    if (action === 'set-rollback-target') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Set rollback target must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const roomId = getField(request, 'roomId') ?? getField(request, 'room_id');
      const releaseId = getField(request, 'releaseId') ?? getField(request, 'release_id');
      const release = await otaService.setRollbackTarget({
        roomId,
        releaseId,
        setBy: adminUser._id
      });
      return sendJson(response, 200, { success: true, data: { roomId: String(roomId), release } });
    }

    if (action === 'clear-rollback-target') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Clear rollback target must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const roomId = getField(request, 'roomId') ?? getField(request, 'room_id');
      const result = await otaService.clearRollbackTarget({ roomId });
      return sendJson(response, 200, { success: true, data: result });
    }

    if (action === 'reconcile') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Reconcile must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const result = await reconcileOtaStorage({ notify: true });
      return sendJson(response, 200, { success: true, data: result });
    }

    if (action === 'replace-manifest') {
      if (method !== 'POST') {
        return sendError(response, 405, 'Replace manifest must use POST', 'OTA_PAGE_METHOD_NOT_ALLOWED');
      }
      const releaseId = getField(request, 'id') ?? getField(request, 'releaseId') ?? getField(request, 'release_id');
      const manifestFile = await readSingleUploadFile(rawFiles, 'manifest');
      const release = await otaService.replaceReleaseManifest({
        releaseId,
        manifestFile,
        replacedBy: adminUser._id
      });
      return sendJson(response, 200, { success: true, data: release });
    }

    return sendError(response, 400, `Unknown OTA page action "${action}"`, 'OTA_PAGE_ACTION_INVALID');
  } catch (error) {
    if (error && error.name === 'OtaServiceError') {
      return sendError(
        response,
        error.statusCode || 400,
        error.message,
        error.code || 'OTA_ERROR',
        error.details
      );
    }
    logger.error('Admin OTA page request failed', {
      action,
      error: error && error.message
    });
    return sendError(response, 500, 'Internal server error', 'OTA_INTERNAL_ERROR');
  } finally {
    await cleanupUploadFiles(rawFiles);
  }
}

module.exports = otaPageHandler;
module.exports.parseRoomIds = parseRoomIds;
module.exports.readUploadFiles = readUploadFiles;
module.exports.cleanupUploadFiles = cleanupUploadFiles;
