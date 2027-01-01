/**
 * Per-board and API MQTT credential provisioning through the Mosquitto
 * dynamic security plugin.
 *
 * The service talks to the broker's control topic as a dedicated dynsec admin
 * client. It never logs command payloads because they contain plaintext
 * passwords.
 *
 * Board provisioning is mandatory and fail-closed: there is no code path that
 * returns the shared account. Every successful provisioning is read back from
 * the broker and verified against the desired ACL set before a fingerprint is
 * returned to the caller.
 *
 * @module services/mqttProvisioning
 */

'use strict';

const crypto = require('crypto');
const mqtt = require('mqtt');
const { SUBSCRIPTIONS } = require('../mqtt/topics');

const CONTROL_TOPIC = '$CONTROL/dynamic-security/v1';
const RESPONSE_TOPIC = '$CONTROL/dynamic-security/v1/response';
const DEFAULT_TIMEOUT_MS = 5000;
const SHARED_ROLE = 'contech-shared';
const API_ROLE = 'api-server';
const DEFAULT_API_USERNAME = 'contech-api';
const DEFAULT_SHARED_USERNAME = 'contech';

class MqttProvisioningError extends Error {
  constructor(message, code = 'MQTT_PROVISIONING_ERROR') {
    super(message);
    this.name = 'MqttProvisioningError';
    this.code = code;
  }
}

/**
 * A board that cannot be provisioned is refused. The caller must return 503
 * with no credentials; there is no fallback to the shared account.
 */
class ProvisioningRefused extends Error {
  constructor(roomId, espId, cause, message) {
    const detail = message || (cause && cause.message) || 'MQTT broker provisioning failed';
    super(`Provisioning refused for room ${roomId}${espId ? ` (board ${espId})` : ''}: ${detail}`);
    this.name = 'ProvisioningRefused';
    this.code = 'PROVISIONING_REFUSED';
    this.roomId = roomId;
    this.espId = espId;
    this.cause = cause;
    this.httpStatus = 503;
    this.statusCode = 503;
    this.isOperational = true;
  }
}

function isMqttProvisioningEnabled() {
  return String(process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED ?? 'true').toLowerCase() === 'true';
}

function isDynSecEnabled() {
  return String(process.env.MQTT_DYN_SEC_ENABLED ?? 'true').toLowerCase() === 'true';
}

function sharedAccountUsername() {
  return process.env.MQTT_SHARED_USERNAME || DEFAULT_SHARED_USERNAME;
}

function apiUsername() {
  return process.env.MQTT_API_USERNAME
    || (process.env.MQTT_USERNAME && process.env.MQTT_USERNAME !== sharedAccountUsername()
      ? process.env.MQTT_USERNAME
      : DEFAULT_API_USERNAME);
}

function apiPassword() {
  return process.env.MQTT_API_PASSWORD || process.env.MQTT_PASSWORD;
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
  const caFile = process.env.MQTT_DYN_SEC_ADMIN_CA_FILE
    || process.env.MQTT_DYNSEC_ADMIN_CA_FILE
    || '';

  if (!username || !password) {
    throw new MqttProvisioningError(
      'Dynamic-security admin credentials are not configured.',
      'MQTT_PROVISIONING_NOT_CONFIGURED'
    );
  }

  return { brokerUrl, username, password, caFile };
}

function timeoutMs() {
  const parsed = Number(process.env.MQTT_PROVISIONING_TIMEOUT_MS);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TIMEOUT_MS;
}

// Dynsec applies a batch in order, but concurrent batches from multiple room
// operations can interleave. Serialize them so create/rotate/delete operations
// cannot race on the same client or role.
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
      const connectOptions = {
        clientId: `contech-dynsec-${crypto.randomBytes(6).toString('hex')}`,
        username: config.username,
        password: config.password,
        clean: true,
        reconnectPeriod: 0,
        connectTimeout: wait
      };
      if (config.caFile) {
        const fs = require('fs');
        connectOptions.ca = fs.readFileSync(config.caFile);
      }
      client = mqtt.connect(config.brokerUrl, connectOptions);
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

function isNotFoundResponse(response) {
  return Boolean(response && response.error && /not found/i.test(response.error));
}

function normalizeAcl(acl) {
  return {
    acltype: String(acl.acltype || ''),
    topic: String(acl.topic || ''),
    allow: acl.allow !== false,
    priority: Number.isFinite(Number(acl.priority)) ? Number(acl.priority) : 0
  };
}

function aclKey(acl) {
  const normalized = normalizeAcl(acl);
  return `${normalized.acltype}|${normalized.topic}|${normalized.allow ? 1 : 0}|${normalized.priority}`;
}

function canonicalAcls(acls) {
  return (Array.isArray(acls) ? acls : [])
    .map(normalizeAcl)
    .sort((a, b) => aclKey(a).localeCompare(aclKey(b)));
}

function sameAclSet(actual, desired) {
  const left = canonicalAcls(actual).map(aclKey);
  const right = canonicalAcls(desired).map(aclKey);
  if (left.length !== right.length) return false;
  return left.every((key, index) => key === right[index]);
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

function boardSpec(roomId, espId) {
  const username = mqttUsernameForRoom(roomId);
  const rolename = mqttRoleNameForRoom(roomId);
  const acls = canonicalAcls(buildBoardAcls(roomId, espId));
  const fingerprint = crypto.createHash('sha256')
    .update(JSON.stringify({ version: 1, username, rolename, acls }))
    .digest('hex');
  return { username, rolename, acls, fingerprint };
}

function boardAclFingerprint(roomId, espId) {
  return boardSpec(roomId, espId).fingerprint;
}

function assertProvisioningFlags(roomId, espId) {
  if (!isMqttProvisioningEnabled() || !isDynSecEnabled()) {
    throw new ProvisioningRefused(
      roomId,
      espId,
      new Error('per-board MQTT credentials or dynamic security is disabled; refusing to fall back to the shared account')
    );
  }
}

async function readBoardState(roomId, espId) {
  const spec = boardSpec(roomId, espId);
  const responses = await runCommands([
    { command: 'getRole', rolename: spec.rolename },
    { command: 'getClient', username: spec.username }
  ]);
  const [roleResponse, clientResponse] = responses;
  for (const response of [roleResponse, clientResponse]) {
    if (response && response.error && !isNotFoundResponse(response)) {
      throw new MqttProvisioningError(
        `Could not inspect board dynamic-security state: ${response.error}`,
        'MQTT_PROVISIONING_COMMAND_FAILED'
      );
    }
  }
  const role = roleResponse && roleResponse.data && roleResponse.data.role
    ? roleResponse.data.role
    : null;
  const client = clientResponse && clientResponse.data && clientResponse.data.client
    ? clientResponse.data.client
    : null;
  return { spec, role, client };
}

function clientHasRole(client, rolename) {
  return Boolean(client && Array.isArray(client.roles)
    && client.roles.some((role) => role && role.rolename === rolename));
}

function clientIsValid(client, rolename) {
  return Boolean(client && client.disabled !== true && clientHasRole(client, rolename));
}

async function verifyBoardState(roomId, espId) {
  const state = await readBoardState(roomId, espId);
  const roleOk = state.role && sameAclSet(state.role.acls || [], state.spec.acls);
  const clientOk = clientIsValid(state.client, state.spec.rolename);
  if (!roleOk || !clientOk) {
    throw new MqttProvisioningError(
      'Board dynamic-security state did not match the desired role and client after apply.',
      'MQTT_PROVISIONING_VERIFY_FAILED'
    );
  }
  return { ...state, fingerprint: state.spec.fingerprint };
}

function roleCommands(spec, existingRole) {
  if (existingRole && sameAclSet(existingRole.acls || [], spec.acls)) return [];
  const commands = [];
  if (existingRole) commands.push({ command: 'deleteRole', rolename: spec.rolename });
  commands.push({ command: 'createRole', rolename: spec.rolename });
  for (const acl of spec.acls) {
    commands.push({ command: 'addRoleACL', rolename: spec.rolename, ...acl });
  }
  return commands;
}

function rebuildClientCommands(spec, password, existingClient) {
  const commands = [];
  if (existingClient) commands.push({ command: 'deleteClient', username: spec.username });
  commands.push({ command: 'createClient', username: spec.username, password });
  commands.push({ command: 'addClientRole', username: spec.username, rolename: spec.rolename, priority: 0 });
  return commands;
}

function updateClientCommands(spec, password, existingClient) {
  const commands = [];
  if (!existingClient) {
    commands.push({ command: 'createClient', username: spec.username, password });
    commands.push({ command: 'addClientRole', username: spec.username, rolename: spec.rolename, priority: 0 });
    return commands;
  }
  commands.push({ command: 'setClientPassword', username: spec.username, password });
  if (existingClient.disabled === true) {
    commands.push({ command: 'enableClient', username: spec.username });
  }
  const existingRoles = Array.isArray(existingClient.roles) ? existingClient.roles : [];
  if (!existingRoles.some((role) => role && role.rolename === spec.rolename)) {
    commands.push({ command: 'addClientRole', username: spec.username, rolename: spec.rolename, priority: 0 });
  }
  for (const role of existingRoles) {
    if (role && role.rolename && role.rolename !== spec.rolename) {
      commands.push({ command: 'removeClientRole', username: spec.username, rolename: role.rolename });
    }
  }
  return commands;
}

function restoreRoleCommands(spec, previousRole) {
  const commands = [{ command: 'deleteRole', rolename: spec.rolename }];
  if (previousRole) {
    commands.push({ command: 'createRole', rolename: spec.rolename });
    for (const acl of canonicalAcls(previousRole.acls || [])) {
      commands.push({ command: 'addRoleACL', rolename: spec.rolename, ...acl });
    }
  }
  return commands;
}

async function rollbackProvisionedBoard(spec) {
  // Order matters: delete the half-created client first, remove the role ACLs,
  // then delete the role. Missing entries are expected and ignored.
  const commands = [{ command: 'deleteClient', username: spec.username }];
  for (const acl of spec.acls) {
    commands.push({
      command: 'removeRoleACL',
      rolename: spec.rolename,
      acltype: acl.acltype,
      topic: acl.topic,
      allow: acl.allow,
      priority: acl.priority
    });
  }
  commands.push({ command: 'deleteRole', rolename: spec.rolename });
  try {
    await runCommands(commands);
  } catch {
    // Best effort during rollback: attempt deleting the role alone too.
    try {
      await runCommands([{ command: 'deleteRole', rolename: spec.rolename }]);
    } catch {
      /* ignore cleanup failure; the original provisioning error is thrown */
    }
  }
}

async function rollbackRotatedBoard(spec, previousRole, existingClient) {
  try {
    if (!existingClient) {
      await runCommands([{ command: 'deleteClient', username: spec.username }]);
    }
    if (previousRole) {
      await runCommands(restoreRoleCommands(spec, previousRole));
    } else {
      await runCommands([{ command: 'deleteRole', rolename: spec.rolename }]);
    }
  } catch {
    /* ignore cleanup failure; the original provisioning error is thrown */
  }
}

/**
 * Create (or rebuild) the dynsec client and role for one room and verify the
 * stored result by reading it back from the broker.
 * @param {{roomId: string, espId: string, username?: string, password?: string}} input
 * @returns {Promise<{username: string, password: string, roleName: string, fingerprint: string}>}
 */
async function provisionBoard(input) {
  const { roomId, espId } = input || {};
  assertProvisioningFlags(roomId, espId);
  const password = input && input.password ? input.password : generateMqttPassword();
  if (!roomId || !espId || !password) {
    throw new ProvisioningRefused(roomId, espId, new Error('roomId, espId and password are required'));
  }

  const spec = boardSpec(roomId, espId);

  try {
    const state = await readBoardState(roomId, espId);
    const commands = [
      ...roleCommands(spec, state.role),
      ...rebuildClientCommands(spec, password, state.client)
    ];
    if (commands.length > 0) {
      const responses = await runCommands(commands);
      assertNoUnexpectedErrors(responses, [/not found/i]);
    }
    await verifyBoardState(roomId, espId);
    return {
      username: spec.username,
      password,
      roleName: spec.rolename,
      fingerprint: spec.fingerprint
    };
  } catch (error) {
    if (error instanceof ProvisioningRefused) throw error;
    await rollbackProvisionedBoard(spec);
    throw new ProvisioningRefused(roomId, espId, error);
  }
}

/**
 * Rotate only the password for an existing board client while bringing the
 * role ACLs and client role assignment into the verified desired state.
 * @param {{roomId: string, espId: string, username?: string, password: string}} input
 * @returns {Promise<{username: string, roleName: string, fingerprint: string}>}
 */
async function rotateBoardPassword(input) {
  const { roomId, espId, password } = input || {};
  assertProvisioningFlags(roomId, espId);
  if (!roomId || !espId || !password) {
    throw new ProvisioningRefused(roomId, espId, new Error('roomId, espId and password are required'));
  }

  const spec = boardSpec(roomId, espId);
  let previousRole = null;
  let existingClient = null;

  try {
    const state = await readBoardState(roomId, espId);
    previousRole = state.role;
    existingClient = state.client;
    const commands = [
      ...roleCommands(spec, state.role),
      ...updateClientCommands(spec, password, state.client)
    ];
    if (commands.length > 0) {
      const responses = await runCommands(commands);
      assertNoUnexpectedErrors(responses, [/not found/i]);
    }
    await verifyBoardState(roomId, espId);
    return {
      username: spec.username,
      roleName: spec.rolename,
      fingerprint: spec.fingerprint
    };
  } catch (error) {
    if (error instanceof ProvisioningRefused) throw error;
    await rollbackRotatedBoard(spec, previousRole, existingClient);
    throw new ProvisioningRefused(roomId, espId, error);
  }
}

/**
 * Rotate a board password, provisioning the client if it does not exist yet.
 * @param {{roomId: string, espId: string, username?: string, password: string}} input
 * @returns {Promise<{provisioned: boolean, fingerprint: string}>}
 */
async function ensureBoardPassword(input) {
  assertProvisioningFlags(input && input.roomId, input && input.espId);
  // rotateBoardPassword creates the role/client when they are missing, brings
  // ACLs and role assignment to the desired state, reads it back and verifies.
  const rotated = await rotateBoardPassword(input);
  return { provisioned: false, fingerprint: rotated.fingerprint };
}

/**
 * Read the broker state and verify it matches the desired board role/client.
 * @param {{roomId: string, espId: string}} input
 * @returns {Promise<{valid: boolean, fingerprint: string}>}
 */
async function verifyBoardProvisioning({ roomId, espId }) {
  assertProvisioningFlags(roomId, espId);
  const state = await readBoardState(roomId, espId);
  const roleOk = Boolean(state.role) && sameAclSet(state.role.acls || [], state.spec.acls);
  const clientOk = clientIsValid(state.client, state.spec.rolename);
  if (!roleOk || !clientOk) {
    return { valid: false, fingerprint: state.spec.fingerprint };
  }
  return { valid: true, fingerprint: state.spec.fingerprint };
}

/**
 * Remove a board's dynsec client and role. Missing entries are ignored.
 * @param {{roomId: string, username?: string}} input
 * @returns {Promise<void>}
 */
async function deprovisionBoard({ roomId, username }) {
  const clientUsername = username || mqttUsernameForRoom(roomId);
  const commands = [
    { command: 'deleteClient', username: clientUsername },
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

/**
 * ACLs for the API's own least-privilege broker identity (`contech-api`).
 * Matches the topics the API actually publishes and subscribes to in
 * src/mqtt/topics.js, not a broad home-automation/# grant.
 */
function apiServerAcls() {
  const acls = [];
  const publishTopics = [
    'home-automation/esp/room/+/#',
    'home-automation/esp/+/auth/response',
    'home-automation/esp/+/compact-state/response',
    'home-automation/esp/+/ota/check',
    'home-automation/esp/+/ota/res/manifest',
    'home-automation/esp/+/ota/res/chunk',
    'home-automation/+/state',
    'home-automation/+/status',
    'home-automation/+/task',
    'home-automation/room/+/state'
  ];
  for (const topic of publishTopics) {
    acls.push({ acltype: 'publishClientSend', topic, allow: true, priority: 0 });
  }

  const subscribeTopics = new Set(SUBSCRIPTIONS.map((entry) => entry.topic));
  subscribeTopics.add('home-automation/esp/+/status');
  for (const topic of subscribeTopics) {
    acls.push({ acltype: 'publishClientReceive', topic, allow: true, priority: 0 });
    acls.push({ acltype: 'subscribePattern', topic, allow: true, priority: 0 });
  }
  return canonicalAcls(acls);
}

function apiEndpointFingerprint() {
  return crypto.createHash('sha256')
    .update(JSON.stringify({ version: 1, role: API_ROLE, acls: apiServerAcls() }))
    .digest('hex');
}

/**
 * Ensure the API's own dynsec role and client exist and are verified. This is
 * idempotent and never touches the shared account or its role.
 * @param {{username?: string, password?: string}} [input]
 * @returns {Promise<{username: string, roleName: string, fingerprint: string}>}
 */
async function ensureApiIdentity(input = {}) {
  const username = input.username || apiUsername();
  const password = input.password || apiPassword();
  if (!username || !password) {
    throw new MqttProvisioningError(
      'MQTT_API_USERNAME/MQTT_API_PASSWORD are required to provision the API broker identity.',
      'MQTT_PROVISIONING_NOT_CONFIGURED'
    );
  }
  if (username === sharedAccountUsername()) {
    throw new MqttProvisioningError(
      'Refusing to provision the shared account as the API identity.',
      'MQTT_PROVISIONING_SHARED_IDENTITY'
    );
  }

  const desiredAcls = apiServerAcls();
  const lookup = await runCommands([
    { command: 'getRole', rolename: API_ROLE },
    { command: 'getClient', username }
  ]);
  const [roleResponse, clientResponse] = lookup;
  for (const response of [roleResponse, clientResponse]) {
    if (response && response.error && !isNotFoundResponse(response)) {
      throw new MqttProvisioningError(
        `Could not inspect the API MQTT identity: ${response.error}`,
        'MQTT_PROVISIONING_COMMAND_FAILED'
      );
    }
  }
  const existingRole = !isNotFoundResponse(roleResponse) && roleResponse && roleResponse.data
    ? roleResponse.data.role
    : null;
  const existingClient = !isNotFoundResponse(clientResponse) && clientResponse && clientResponse.data
    ? clientResponse.data.client
    : null;

  const commands = [];
  if (!existingRole || !sameAclSet(existingRole.acls || [], desiredAcls)) {
    if (existingRole) commands.push({ command: 'deleteRole', rolename: API_ROLE });
    commands.push({ command: 'createRole', rolename: API_ROLE });
    for (const acl of desiredAcls) {
      commands.push({ command: 'addRoleACL', rolename: API_ROLE, ...acl });
    }
  }
  if (!existingClient) {
    commands.push({ command: 'createClient', username, password });
    commands.push({ command: 'addClientRole', username, rolename: API_ROLE, priority: 0 });
  } else {
    commands.push({ command: 'setClientPassword', username, password });
    if (existingClient.disabled === true) commands.push({ command: 'enableClient', username });
    const roles = Array.isArray(existingClient.roles) ? existingClient.roles : [];
    if (!roles.some((role) => role && role.rolename === API_ROLE)) {
      commands.push({ command: 'addClientRole', username, rolename: API_ROLE, priority: 0 });
    }
    for (const role of roles) {
      if (role && role.rolename && role.rolename !== API_ROLE) {
        commands.push({ command: 'removeClientRole', username, rolename: role.rolename });
      }
    }
  }
  if (commands.length > 0) {
    const responses = await runCommands(commands);
    assertNoUnexpectedErrors(responses, [/not found/i]);
  }

  const check = await runCommands([
    { command: 'getRole', rolename: API_ROLE },
    { command: 'getClient', username }
  ]);
  const verifiedRole = check[0] && check[0].data && check[0].data.role;
  const verifiedClient = check[1] && check[1].data && check[1].data.client;
  if (!verifiedRole || !sameAclSet(verifiedRole.acls || [], desiredAcls)
    || !verifiedClient || verifiedClient.disabled === true
    || !clientHasRole(verifiedClient, API_ROLE)) {
    throw new MqttProvisioningError(
      'API MQTT identity did not verify after apply.',
      'MQTT_PROVISIONING_VERIFY_FAILED'
    );
  }
  return { username, roleName: API_ROLE, fingerprint: apiEndpointFingerprint() };
}

/**
 * Make sure the legacy/shared MQTT account has a dynsec role. The dynsec
 * plugin applies its default-deny ACLs even to password_file users, so without
 * this the API and old boards would lose access as soon as the plugin loads.
 *
 * This is idempotent and does not delete or disable the shared client. It is
 * never used as a board fallback; board provisioning refuses instead.
 * @returns {Promise<void>}
 */
async function ensureSharedAccount() {
  const username = process.env.MQTT_SHARED_USERNAME
    || process.env.MQTT_USERNAME
    || DEFAULT_SHARED_USERNAME;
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

  const existingClient = !isNotFoundResponse(clientResponse) && clientResponse
    && clientResponse.data && clientResponse.data.client
    ? clientResponse.data.client
    : null;
  // A disabled shared client is the retired state. Leave it and its role
  // untouched; enabling it again is a deliberate operator action.
  if (existingClient && existingClient.disabled === true) {
    return;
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

  if (!existingClient) {
    commands.push({ command: 'createClient', username, password });
    commands.push({ command: 'addClientRole', username, rolename: SHARED_ROLE, priority: 0 });
  } else {
    // Re-sync the password so a changed .env value cannot leave the broker
    // with a stale shared-account hash.
    commands.push({ command: 'setClientPassword', username, password });
    const roles = Array.isArray(existingClient.roles) ? existingClient.roles : [];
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
  ProvisioningRefused,
  SHARED_ROLE,
  API_ROLE,
  DEFAULT_API_USERNAME,
  DEFAULT_SHARED_USERNAME,
  isMqttProvisioningEnabled,
  isDynSecEnabled,
  sharedAccountUsername,
  apiUsername,
  apiPassword,
  generateMqttPassword,
  mqttUsernameForRoom,
  mqttRoleNameForRoom,
  buildBoardAcls,
  boardAclFingerprint,
  apiServerAcls,
  provisionBoard,
  rotateBoardPassword,
  ensureBoardPassword,
  verifyBoardProvisioning,
  deprovisionBoard,
  ensureApiIdentity,
  ensureSharedAccount
};
