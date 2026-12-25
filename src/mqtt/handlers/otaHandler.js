/**
 * Inbound OTA and diag MQTT handlers.
 *
 * OTA request frames are raw binary and are never JSON-parsed. Malformed frames
 * and unknown boards are ignored silently: the firmware contract has no OTA
 * error response and treats anything unexpected as a timeout.
 *
 * @module mqtt/handlers/otaHandler
 */

'use strict';

const logger = require('../../config/logger');
const otaService = require('../../services/otaService');
const { resolveRoomIdForEsp } = require('./espHandler');

const DIAG_FIELDS = ['fw', 'slot', 'hw', 'reset', 'uptime', 'rssi', 'ota'];

async function handleOtaRequestMessage(espId, rawMessage) {
  try {
    const roomId = await resolveRoomIdForEsp(espId);
    if (!roomId) {
      logger.debug('Ignoring OTA request for unknown board', { espId });
      return;
    }
    const buffer = Buffer.isBuffer(rawMessage) ? rawMessage : Buffer.from(rawMessage || []);
    await otaService.handleOtaRequest({ roomId, boardId: espId, rawMessage: buffer });
  } catch (error) {
    logger.error('Error handling OTA request', { espId, error: error.message });
  }
}

async function handleDiagMessage(espId, payload) {
  try {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return;
    if (!DIAG_FIELDS.some((field) => Object.prototype.hasOwnProperty.call(payload, field))) {
      logger.debug('Ignoring malformed ESP diag payload', { espId });
      return;
    }

    const roomId = await resolveRoomIdForEsp(espId);
    if (!roomId) {
      logger.debug('Ignoring diag for unknown board', { espId });
      return;
    }
    await otaService.handleDiag({ roomId, boardId: espId, payload });
  } catch (error) {
    logger.error('Error handling ESP diag message', { espId, error: error.message });
  }
}

module.exports = {
  handleOtaRequestMessage,
  handleDiagMessage
};
