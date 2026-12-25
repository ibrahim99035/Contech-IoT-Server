/**
 * Per-board MQTT credential provisioning through the Mosquitto dynamic
 * security plugin.
 *
 * The service talks to the broker's control topic as a dedicated dynsec admin
 * client. It never logs command payloads because they contain plaintext board
 * passwords.
 *
 * @module services/mqttProvisioning
 */

'use strict';

const crypto = require('crypto');
const mqtt = require('mqtt');

const CONTROL_TOPIC = '$CONTROL/dynamic-security/v1';
const RESPONSE_TOPIC = '$CONTROL/dynamic-security/v1/response';
const DEFAULT_TIMEOUT_MS = 5000;
const SHARED_ROLE = 'contech-shared';

class MqttProvisioningError extends Error {
  constructor(message, code = 'MQTT_PROVISIONING_ERROR') {
    super(message);
    this.name = 'MqttProvisioningError';
    this.code = code;
  }
}

function isMqttProvisioningEnabled() {
  return String(process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED ?? 'false').toLowerCase() === 'true';
}

function generateMqttPassword() {
  // 24 random bytes -> 32 base64url characters, matching the room-secret
  // length so firmware can use one buffer size for both values.
  return crypto.randomBytes(24).toString('base64url');
}

function mqttUsernameForRoom(roomId) {
  return `board_${roomId}`;
}

function mqttRoleNameForRoom(roomId) {
  return `board_${roomId}`;
}

function adminConfig() {
  const brokerUrl = process.env.MQTT_DYN_SEC_ADMIN_BROKER_URL
    || process.env.MQTT_BROKER_URL
    || 'mqtt://localhost:1883';
  const username = process.env.MQTT_DYN_SEC_ADMIN_USERNAME
    || process.env.MQTT_DYNSEC_ADMIN_USERNAME;
  const password = process.env.MQTT_DYN_SEC_ADMIN_PASSWORD
    || process.env.MQTT_DYNSEC_ADMIN_PASSWORD;

  if (!username || !password) {
    throw new MqttProvisioningError(
      'Dynamic-security admin credentials are not configured.',
      'MQTT_PROVISIONING_NOT_CONFIGURED'
    );
  }

  return { brokerUrl, username, password };
}

function timeoutMs() {
  const parsed = Number(process.env.MQTT_PROVISIONING_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

// Dynsec applies a batch atomically per message, but concurrent batches from
// multiple room operations can interleave. Serialize them so create/rotate/
// delete operations cannot race on the same client or role.
let commandQueue = Promise.resolve();

/**
 * Publish one dynsec command batch and wait for its response.
 * @param {Array<object>} commands
 * @returns {Promise<Array<object>>}
 */
function runCommands(commands) {
  const task = () => runCommandsInternal(commands);
  const result = commandQueue.then(task, task);
  commandQueue = result.catch(() => {});
  return result;
}

function runCommandsInternal(commands) {
  if (!Array.isArray(commands) || commands.length === 0) {
    return Promise.reject(new MqttProvisioningError('No dynamic-security commands supplied.', 'MQTT_PROVISIONING_EMPTY'));
  }

  let config;
  try {
    config = adminConfig();
  } catch (error) {
    return Promise.reject(error);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    let client = null;

    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (client) {
        try { client.end(true); } catch { /* ignore */ }
      }
      if (error) reject(error);
      else resolve(value);
    };

    const wait = timeoutMs();
    timer = setTimeout(() => {
      finish(new MqttProvisioningError('Timed out waiting for the MQTT broker dynamic-security response.', 'MQTT_PROVISIONING_TIMEOUT'));
    }, wait);

    try {
      client = mqtt.connect(config.brokerUrl, {
        clientId: `contech-dynsec-${crypto.randomBytes(6).toString('hex')}`,
        username: config.username,
        password: config.password,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: wait
      });
    } catch (error) {
      finish(new MqttProvisioningError(`Could not connect to the MQTT broker: ${error.message}`, 'MQTT_PROVISIONING_CONNECT_FAILED'));
      return;
    }

    client.on('error', (error) => {
      finish(new MqttProvisioningError(`MQTT provisioning connection failed: ${error.message}`, 'MQTT_PROVISIONING_CONNECT_FAILED'));
    });

    client.on('close', () => {
      if (!settled) {
        finish(new MqttProvisioningError('MQTT provisioning connection closed before a response arrived.', 'MQTT_PROVISIONING_CONNECTION_CLOSED'));
      }
    });

    client.on('connect', () => {
      client.subscribe(RESPONSE_TOPIC, { qos: 1 }, (subscribeError, granted) => {
        if (subscribeError) {
          finish(new MqttProvisioningError(`Could not subscribe to the dynamic-security response topic: ${subscribeError.message}`, 'MQTT_PROVISIONING_SUBSCRIBE_FAILED'));
          return;
        }
        const qos = granted && granted[0] ? granted[0].qos : 128;
        if (qos === 128) {
          finish(new MqttProvisioningError('The dynamic-security admin client is not allowed to read its response topic.', 'MQTT_PROVISIONING_SUBSCRIBE_DENIED'));
          return;
        }

        client.publish(CONTROL_TOPIC, JSON.stringify({ commands }), { qos: 1 }, (publishError) => {
          if (publishError) {
            finish(new MqttProvisioningError(`Could not publish dynamic-security commands: ${publishError.message}`, 'MQTT_PROVISIONING_PUBLISH_FAILED'));
          }
        });
      });
    });

    client.on('message', (topic, payload) => {
      if (topic !== RESPONSE_TOPIC) return;
      let parsed;
      try {
        parsed = JSON.parse(payload.toString());
      } catch {
        finish(new MqttProvisioningError('The broker returned an invalid dynamic-security response.', 'MQTT_PROVISIONING_BAD_RESPONSE'));
        return;
      }
      if (!parsed || !Array.isArray(parsed.responses)) {
        finish(new MqttProvisioningError('The broker returned an unexpected dynamic-security response.', 'MQTT_PROVISIONING_BAD_RESPONSE'));
        return;
      }
      if (parsed.responses.length !== commands.length) {
        finish(new MqttProvisioningError('The broker returned an incomplete dynamic-security response.', 'MQTT_PROVISIONING_BAD_RESPONSE'));
        return;
      }
      finish(null, parsed.responses);
    });
  });
}

function assertNoUnexpectedErrors(responses, allowed = []) {
  for (const response of responses) {
    if (!response || !response.error) continue;
    if (allowed.some((pattern) => pattern.test(response.error))) continue;
    throw new MqttProvisioningError(
      `Dynamic-security command "${response.command}" failed: ${response.error}`,
      'MQTT_PROVISIONING_COMMAND_FAILED'
    );
  }
}

/**
 * Build the ACL set for a board using only its persisted/effective board id.
 * The legacy esp_<roomId> topic is not added when the room has a custom
 * esp_id, so the broker ACL matches the server-side identity binding.
 * @param {string} roomId
 * @param {string} espId
 * @returns {Array<{acltype: string, topic: string, allow: boolean, priority: number}>}
 */
function buildBoardAcls(roomId, espId) {
  const boardId = String(espId || `esp_${roomId}` || '').trim();
  if (!boardId) return [];
  const acls = [];
  const own = `home-automation/esp/${boardId}`;

  // Explicit publish allow-list: the legacy board topics plus the two OTA
  // inbound topics. The board cannot publish ota/check or ota/res/* (those are
  // server-to-board only).
  const publishTopics = [
    `${own}/auth`,
    `${own}/compact-state`,
    `${own}/disconnect`,
    `${own}/status`,
    `${own}/ota/req`,
    `${own}/diag`
  ];
  for (const topic of publishTopics) {
    acls.push({ acltype: 'publishClientSend', topic, allow: true, priority: 0 });
  }

  // Explicit receive/subscribe allow-list: legacy responses, the three OTA
  // board-bound topics, and the room command topics. The board cannot
  // subscribe to ota/req or diag, and cannot see another board's OTA topics.
  const receiveTopics = [
    `${own}/auth/response`,
    `${own}/compact-state/response`,
    `${own}/ota/check`,
    `${own}/ota/res/manifest`,
    `${own}/ota/res/chunk`,
    `home-automation/esp/room/${roomId}/#`
  ];
  for (const topic of receiveTopics) {
    for (const acltype of ['publishClientReceive', 'subscribePattern']) {
      acls.push({ acltype, topic, allow: true, priority: 0 });
    }
  }

  return acls;
}

function boardCommands({ roomId, espId, username, password }) {
  if (!roomId || !username || !password) {
    throw new MqttProvisioningError('Room id, username and password are required.', 'MQTT_PROVISIONING_INVALID_INPUT');
  }

  const roleName = mqttRoleNameForRoom(roomId);
  const commands = [
    // Rebuild the role from scratch. Deleting a missing client/role is
    // expected on first provisioning and is tolerated below.
    { command: 'deleteClient', username },
    { command: 'deleteRole', rolename: roleName },
    { command: 'createRole', rolename: roleName }
  ];

  for (const acl of buildBoardAcls(roomId, espId)) {
    commands.push({ command: 'addRoleACL', rolename: roleName, ...acl });
  }

  commands.push(
    { command: 'createClient', username, password },
    { command: 'addClientRole', username, rolename: roleName, priority: 0 }
  );

  return commands;
}

/**
 * Create (or rebuild) the dynsec client and role for one room.
 * @param {{roomId: string, espId: string, username: string, password: string}} input
 * @returns {Promise<void>}
 */
async function provisionBoard(input) {
  const commands = boardCommands(input);
  const responses = await runCommands(commands);
  assertNoUnexpectedErrors(responses, [/not found/i]);
}

/**
 * Rotate only the password for an existing board client. The ACL role is left
 * untouched, so a failed rotation cannot remove topic permissions.
 * @param {{username: string, password: string}} input
 * @returns {Promise<void>}
 */
async function rotateBoardPassword({ username, password }) {
  if (!username || !password) {
    throw new MqttProvisioningError('Username and password are required.', 'MQTT_PROVISIONING_INVALID_INPUT');
  }
  const responses = await runCommands([{ command: 'modifyClient', username, password }]);
  assertNoUnexpectedErrors(responses);
}

async function rotateBoardPasswordWithRetry(input) {
  try {
    await rotateBoardPassword(input);
  } catch (error) {
    const retryable = new Set([
      'MQTT_PROVISIONING_TIMEOUT',
      'MQTT_PROVISIONING_CONNECTION_CLOSED',
      'MQTT_PROVISIONING_CONNECT_FAILED'
    ]);
    if (!retryable.has(error.code)) throw error;
    // modifyClient is idempotent for the same password. A lost response after
    // a successful change is the dangerous case, so retry once with the same
    // value before telling the caller rotation failed.
    await rotateBoardPassword(input);
  }
}

/**
 * Rotate a board password, provisioning the client if it does not exist yet.
 * @param {{roomId: string, espId: string, username: string, password: string}} input
 * @returns {Promise<{provisioned: boolean}>}
 */
async function ensureBoardPassword(input) {
  try {
    await rotateBoardPasswordWithRetry(input);
    return { provisioned: false };
  } catch (error) {
    if (error.code !== 'MQTT_PROVISIONING_COMMAND_FAILED' || !/not found/i.test(error.message)) {
      throw error;
    }
    await provisionBoard(input);
    return { provisioned: true };
  }
}

/**
 * Remove a board's dynsec client and role. Missing entries are ignored.
 * @param {{roomId: string, username: string}} input
 * @returns {Promise<void>}
 */
async function deprovisionBoard({ roomId, username }) {
  const commands = [
    { command: 'deleteClient', username },
    { command: 'deleteRole', rolename: mqttRoleNameForRoom(roomId) }
  ];
  const responses = await runCommands(commands);
  assertNoUnexpectedErrors(responses, [/not found/i]);
}

function sharedAccountAcls() {
  return [
    { acltype: 'publishClientSend', topic: 'home-automation/#', allow: true, priority: 0 },
    { acltype: 'publishClientReceive', topic: 'home-automation/#', allow: true, priority: 0 },
    { acltype: 'subscribePattern', topic: 'home-automation/#', allow: true, priority: 0 },
    { acltype: 'publishClientReceive', topic: 'contech/presence/#', allow: true, priority: 0 },
    { acltype: 'subscribePattern', topic: 'contech/presence/#', allow: true, priority: 0 }
  ];
}

function isNotFoundResponse(response) {
  return Boolean(response && response.error && /not found/i.test(response.error));
}

/**
 * Make sure the legacy/shared MQTT account has a dynsec role. The dynsec
 * plugin applies its default-deny ACLs even to password_file users, so without
 * this the API and old boards would lose access as soon as the plugin loads.
 *
 * This is idempotent: it only adds missing ACLs and role assignments. It does
 * not delete the shared client, because old boards may be connected to it.
 * @returns {Promise<void>}
 */
async function ensureSharedAccount() {
  const username = process.env.MQTT_USERNAME;
  const password = process.env.MQTT_PASSWORD;
  if (!username || !password) {
    throw new MqttProvisioningError(
      'MQTT_USERNAME/MQTT_PASSWORD are required to bootstrap the shared dynsec account.',
      'MQTT_PROVISIONING_NOT_CONFIGURED'
    );
  }

  const lookup = await runCommands([
    { command: 'getRole', rolename: SHARED_ROLE },
    { command: 'getClient', username }
  ]);

  const roleResponse = lookup[0];
  const clientResponse = lookup[1];
  for (const response of [roleResponse, clientResponse]) {
    if (response && response.error && !isNotFoundResponse(response)) {
      throw new MqttProvisioningError(
        `Could not inspect the shared MQTT account: ${response.error}`,
        'MQTT_PROVISIONING_COMMAND_FAILED'
      );
    }
  }

  const commands = [];
  const desiredAcls = sharedAccountAcls();

  if (isNotFoundResponse(roleResponse)) {
    commands.push({ command: 'createRole', rolename: SHARED_ROLE });
    for (const acl of desiredAcls) {
      commands.push({ command: 'addRoleACL', rolename: SHARED_ROLE, ...acl });
    }
  } else {
    const existing = roleResponse && roleResponse.data && roleResponse.data.role
      && Array.isArray(roleResponse.data.role.acls)
      ? roleResponse.data.role.acls
      : [];
    const existingKeys = new Set(existing.map((acl) => `${acl.acltype}|${acl.topic}`));
    for (const acl of desiredAcls) {
      if (!existingKeys.has(`${acl.acltype}|${acl.topic}`)) {
        commands.push({ command: 'addRoleACL', rolename: SHARED_ROLE, ...acl });
      }
    }
  }

  if (isNotFoundResponse(clientResponse)) {
    commands.push({ command: 'createClient', username, password });
    commands.push({ command: 'addClientRole', username, rolename: SHARED_ROLE, priority: 0 });
  } else {
    // Re-sync the password so a changed .env value cannot leave the broker
    // with a stale shared-account hash.
    commands.push({ command: 'modifyClient', username, password });
    const roles = clientResponse && clientResponse.data && clientResponse.data.client
      && Array.isArray(clientResponse.data.client.roles)
      ? clientResponse.data.client.roles
      : [];
    if (!roles.some((role) => role.rolename === SHARED_ROLE)) {
      commands.push({ command: 'addClientRole', username, rolename: SHARED_ROLE, priority: 0 });
    }
  }

  if (commands.length > 0) {
    const responses = await runCommands(commands);
    assertNoUnexpectedErrors(responses);
  }
}

module.exports = {
  MqttProvisioningError,
  isMqttProvisioningEnabled,
  generateMqttPassword,
  mqttUsernameForRoom,
  mqttRoleNameForRoom,
  buildBoardAcls,
  provisionBoard,
  rotateBoardPassword,
  ensureBoardPassword,
  deprovisionBoard,
  ensureSharedAccount
};
