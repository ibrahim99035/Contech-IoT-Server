/**
 * OTA MQTT publishers.
 *
 * Every OTA publish uses QoS 1 and retain=false as required by the firmware
 * contract. The board ignores payloads on `ota/check`; no error response is
 * ever published on the manifest or chunk topics.
 *
 * A publish is only reported as successful after the broker acknowledges the
 * QoS 1 publish (the mqtt.js callback completes without error), or after the
 * confirmation timeout expires and the publish is treated as failed.
 *
 * @module mqtt/publishers/otaPublisher
 */

'use strict';

const { context } = require('../context');
const { topics } = require('../topics');
const logger = require('../../config/logger');
const { guardEspPublish } = require('../../services/sharedAccountGuard');

const DEFAULT_PUBLISH_CONFIRM_TIMEOUT_MS = 5000;

function getPublishConfirmTimeoutMs() {
  const raw = Number(process.env.OTA_PUBLISH_CONFIRM_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : DEFAULT_PUBLISH_CONFIRM_TIMEOUT_MS;
}

function publishChecked(topic, payload, label) {
  return new Promise((resolve) => {
    if (!context.client || !context.client.connected) {
      logger.error(`MQTT client not connected (${label})`, { topic });
      resolve(false);
      return;
    }

    let settled = false;
    let timer = null;
    const timeoutMs = getPublishConfirmTimeoutMs();
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(ok);
    };

    timer = setTimeout(() => {
      logger.error(`${label} publish was not confirmed by the broker`, { topic, timeoutMs });
      finish(false);
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      context.client.publish(
        topic,
        payload,
        { qos: 1, retain: false },
        (error) => {
          if (error) {
            logger.error(`${label} publish failed`, { topic, error: error.message });
            finish(false);
            return;
          }
          finish(true);
        }
      );
    } catch (error) {
      logger.error(`${label} publish threw`, { topic, error: error.message });
      finish(false);
    }
  });
}

/**
 * Trigger a board update check. The board ignores the payload content.
 * @param {string} boardId effective board id (for example `esp_<roomId>`)
 * @param {string|Buffer} [payload='1']
 * @returns {Promise<boolean>} true only after broker confirmation
 */
async function publishOtaCheck(boardId, payload = '1', options = {}) {
  await guardEspPublish(boardId, options);
  return publishChecked(topics.otaCheck(boardId), payload, 'publishOtaCheck');
}

/**
 * Publish the exact 120-byte signed manifest to a board.
 * @param {string} boardId
 * @param {Buffer} manifestBuffer
 * @returns {Promise<boolean>} true only after broker confirmation
 */
async function publishOtaManifest(boardId, manifestBuffer, options = {}) {
  await guardEspPublish(boardId, options);
  return publishChecked(topics.otaManifestResponse(boardId), manifestBuffer, 'publishOtaManifest');
}

/**
 * Publish a chunk payload (`offset || image bytes`) to a board.
 * @param {string} boardId
 * @param {Buffer} chunkPayload
 * @returns {Promise<boolean>} true only after broker confirmation
 */
async function publishOtaChunk(boardId, chunkPayload, options = {}) {
  await guardEspPublish(boardId, options);
  return publishChecked(topics.otaChunkResponse(boardId), chunkPayload, 'publishOtaChunk');
}

module.exports = {
  DEFAULT_PUBLISH_CONFIRM_TIMEOUT_MS,
  publishOtaCheck,
  publishOtaManifest,
  publishOtaChunk
};
