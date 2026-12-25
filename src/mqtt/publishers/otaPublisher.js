/**
 * OTA MQTT publishers.
 *
 * Every OTA publish uses QoS 1 and retain=false as required by the firmware
 * contract. The board ignores payloads on `ota/check`; no error response is
 * ever published on the manifest or chunk topics.
 *
 * @module mqtt/publishers/otaPublisher
 */

'use strict';

const { context } = require('../context');
const { topics } = require('../topics');
const logger = require('../../config/logger');

function publishChecked(topic, payload, label) {
  if (!context.client || !context.client.connected) {
    logger.error(`MQTT client not connected (${label})`, { topic });
    return false;
  }

  try {
    context.client.publish(topic, payload, { qos: 1, retain: false }, (error) => {
      if (error) {
        logger.error(`${label} publish failed`, { topic, error: error.message });
      }
    });
    return true;
  } catch (error) {
    logger.error(`${label} publish threw`, { topic, error: error.message });
    return false;
  }
}

/**
 * Trigger a board update check. The board ignores the payload content.
 * @param {string} boardId effective board id (for example `esp_<roomId>`)
 * @param {string|Buffer} [payload='1']
 */
function publishOtaCheck(boardId, payload = '1') {
  return publishChecked(topics.otaCheck(boardId), payload, 'publishOtaCheck');
}

/**
 * Publish the exact 120-byte signed manifest to a board.
 * @param {string} boardId
 * @param {Buffer} manifestBuffer
 */
function publishOtaManifest(boardId, manifestBuffer) {
  return publishChecked(topics.otaManifestResponse(boardId), manifestBuffer, 'publishOtaManifest');
}

/**
 * Publish a chunk payload (`offset || image bytes`) to a board.
 * @param {string} boardId
 * @param {Buffer} chunkPayload
 */
function publishOtaChunk(boardId, chunkPayload) {
  return publishChecked(topics.otaChunkResponse(boardId), chunkPayload, 'publishOtaChunk');
}

module.exports = {
  publishOtaCheck,
  publishOtaManifest,
  publishOtaChunk
};
