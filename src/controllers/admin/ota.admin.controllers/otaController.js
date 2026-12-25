/**
 * Admin OTA controllers (upload/list/delete/trigger/status).
 * Every handler is mounted behind protect + authorizeRoles('admin').
 *
 * @module controllers/admin/ota.admin.controllers/otaController
 */

'use strict';

const logger = require('../../../config/logger');
const otaService = require('../../../services/otaService');

function sendError(res, error) {
  if (error && error.name === 'OtaServiceError') {
    const payload = {
      success: false,
      message: error.message,
      code: error.code || 'OTA_ERROR'
    };
    if (error.details !== undefined) payload.details = error.details;
    return res.status(error.statusCode || 400).json(payload);
  }

  logger.error('Admin OTA request failed', { error: error && error.message });
  return res.status(500).json({
    success: false,
    message: 'Internal server error',
    code: 'OTA_INTERNAL_ERROR'
  });
}

async function uploadRelease(req, res) {
  try {
    const files = Array.isArray(req.files) ? req.files : [];
    const release = await otaService.uploadRelease({
      files,
      uploadedBy: req.user ? req.user._id : null
    });
    return res.status(201).json({ success: true, data: release });
  } catch (error) {
    return sendError(res, error);
  }
}

async function listReleases(req, res) {
  try {
    const releases = await otaService.listReleases({
      hwRev: req.query.hw_rev !== undefined ? req.query.hw_rev : req.query.hwRev,
      slot: req.query.slot
    });
    return res.status(200).json({ success: true, count: releases.length, data: releases });
  } catch (error) {
    return sendError(res, error);
  }
}

async function getReleaseById(req, res) {
  try {
    const release = await otaService.getReleaseById(req.params.id);
    return res.status(200).json({ success: true, data: release });
  } catch (error) {
    return sendError(res, error);
  }
}

async function deleteRelease(req, res) {
  try {
    const release = await otaService.deleteRelease(req.params.id);
    return res.status(200).json({
      success: true,
      message: 'OTA release deleted',
      data: release
    });
  } catch (error) {
    return sendError(res, error);
  }
}

async function triggerUpdate(req, res) {
  try {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    let roomIds;
    if (Array.isArray(body.roomIds)) {
      roomIds = body.roomIds;
    } else if (Array.isArray(body.rooms)) {
      roomIds = body.rooms;
    } else if (body.roomId !== undefined) {
      roomIds = [body.roomId];
    }

    if (!roomIds) {
      return res.status(400).json({
        success: false,
        message: 'Provide roomId or a non-empty roomIds array',
        code: 'OTA_TRIGGER_INVALID'
      });
    }

    const results = await otaService.triggerRooms({
      roomIds,
      requestedBy: req.user ? req.user._id : null
    });
    return res.status(200).json({ success: true, data: { results } });
  } catch (error) {
    return sendError(res, error);
  }
}

async function getStatus(req, res) {
  try {
    const roomId = req.params.roomId || req.query.roomId || req.query.room_id;
    const status = await otaService.getOtaStatus({ roomId });
    return res.status(200).json({ success: true, data: status });
  } catch (error) {
    return sendError(res, error);
  }
}

module.exports = {
  uploadRelease,
  listReleases,
  getReleaseById,
  deleteRelease,
  triggerUpdate,
  getStatus
};
