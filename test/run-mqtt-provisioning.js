/**
 * Real-broker test for per-board MQTT credentials.
 *
 * Starts a throwaway eclipse-mosquitto:2.0.18 container with dynamic security,
 * bootstraps the shared account, provisions two board identities, and verifies
 * the ACL boundaries and password rotation.
 *
 * Docker is required. If it is unavailable the test prints SKIP and exits 0 so
 * the normal test suite can still run on hosts without Docker.
 *
 * Usage: node test/run-mqtt-provisioning.js
 */

'use strict';

const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const mqtt = require('mqtt');

const CONTAINER = `contech-dynsec-test-${process.pid}`;
const HOST_PORT = 1896;
const ADMIN_USER = 'dynadmin';
const ADMIN_PASSWORD = 'DynAdminPass123!';
const SHARED_USER = 'shareduser';
const SHARED_PASSWORD = 'SharedPass123!';
const ROOM_ONE = '64b000000000000000000001';
const ROOM_TWO = '64b000000000000000000002';

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

function docker(args, options = {}) {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: 'pipe', ...options });
}

function dockerAvailable() {
  try {
    docker(['info']);
    return true;
  } catch {
    return false;
  }
}

function waitForPort(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.destroy();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() > deadline) reject(new Error(`Timed out waiting for port ${port}`));
        else setTimeout(attempt, 200);
      });
    };
    attempt();
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function connectClient(username, password, clientId) {
  return new Promise((resolve, reject) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${HOST_PORT}`, {
      username,
      password,
      clientId,
      clean: true,
      reconnectPeriod: 0,
      connectTimeout: 3000
    });
    const timer = setTimeout(() => {
      client.end(true);
      reject(new Error('MQTT connect timeout'));
    }, 4000);

    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('error', (error) => {
      clearTimeout(timer);
      client.end(true);
      reject(error);
    });
  });
}

async function expectConnectFailure(username, password, clientId) {
  try {
    const client = await connectClient(username, password, clientId);
    client.end(true);
    return false;
  } catch {
    return true;
  }
}

function subscribe(client, topic) {
  return new Promise((resolve, reject) => {
    client.subscribe(topic, { qos: 1 }, (error, granted) => {
      if (error) return reject(error);
      const qos = granted && granted[0] ? granted[0].qos : 128;
      if (qos === 128) return reject(new Error(`Subscription denied: ${topic}`));
      resolve();
    });
  });
}

function publish(client, topic, message) {
  return new Promise((resolve, reject) => {
    client.publish(topic, message, { qos: 1 }, (error) => {
      if (error) reject(error);
      else resolve();
    });
  });
}

function nextMessage(client, topic, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      client.off('message', handler);
      reject(new Error(`Timed out waiting for ${topic}`));
    }, timeoutMs);

    function handler(receivedTopic, payload) {
      if (receivedTopic !== topic) return;
      clearTimeout(timer);
      client.off('message', handler);
      resolve(payload.toString());
    }

    client.on('message', handler);
  });
}

async function expectNoMessage(client, topic, trigger, waitMs = 500) {
  let received = false;
  const handler = (receivedTopic) => {
    if (receivedTopic === topic) received = true;
  };
  client.on('message', handler);
  await trigger();
  await sleep(waitMs);
  client.off('message', handler);
  return received === false;
}

async function main() {
  if (!dockerAvailable()) {
    console.log('SKIP: Docker is not available; real-broker provisioning test not run.');
    return;
  }

  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'contech-dynsec-test-'));
  const configDir = path.join(tempRoot, 'config');
  const dataDir = path.join(tempRoot, 'data');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  const config = [
    'persistence false',
    'allow_anonymous false',
    'password_file /mosquitto/config/passwd',
    'listener 1883 0.0.0.0',
    'plugin /usr/lib/mosquitto_dynamic_security.so',
    'plugin_opt_config_file /mosquitto/data/dynamic-security.json',
    'log_dest stdout',
    'log_type error',
    'log_type warning',
    ''
  ].join('\n');
  fs.writeFileSync(path.join(configDir, 'mosquitto.conf'), config, { mode: 0o644 });

  try {
    docker([
      'run', '--rm',
      '-v', `${configDir}:/mosquitto/config`,
      'eclipse-mosquitto:2.0.18',
      'mosquitto_passwd', '-b', '-c', '/mosquitto/config/passwd', SHARED_USER, SHARED_PASSWORD
    ]);
    docker([
      'run', '--rm',
      '-v', `${dataDir}:/mosquitto/data`,
      'eclipse-mosquitto:2.0.18',
      'mosquitto_ctrl', 'dynsec', 'init',
      '/mosquitto/data/dynamic-security.json', ADMIN_USER, ADMIN_PASSWORD
    ]);

    docker([
      'run', '-d', '--name', CONTAINER,
      '-p', `127.0.0.1:${HOST_PORT}:1883`,
      '-v', `${configDir}:/mosquitto/config`,
      '-v', `${dataDir}:/mosquitto/data`,
      'eclipse-mosquitto:2.0.18',
      'mosquitto', '-c', '/mosquitto/config/mosquitto.conf'
    ]);

    await waitForPort(HOST_PORT);

    process.env.MQTT_DYN_SEC_ADMIN_BROKER_URL = `mqtt://127.0.0.1:${HOST_PORT}`;
    process.env.MQTT_DYN_SEC_ADMIN_USERNAME = ADMIN_USER;
    process.env.MQTT_DYN_SEC_ADMIN_PASSWORD = ADMIN_PASSWORD;
    process.env.MQTT_USERNAME = SHARED_USER;
    process.env.MQTT_PASSWORD = SHARED_PASSWORD;
    process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED = 'true';
    process.env.MQTT_PROVISIONING_TIMEOUT_MS = '3000';

    const provisioning = require('../src/services/mqttProvisioning');

    await provisioning.ensureSharedAccount();
    record('shared account bootstrapped', true);

    const shared = await connectClient(SHARED_USER, SHARED_PASSWORD, `shared-${process.pid}`);
    await subscribe(shared, 'home-automation/test/shared');
    const sharedMessage = nextMessage(shared, 'home-automation/test/shared');
    await publish(shared, 'home-automation/test/shared', 'shared-ok');
    record('shared account can publish and receive', (await sharedMessage) === 'shared-ok');

    const boardOne = {
      roomId: ROOM_ONE,
      espId: `esp_${ROOM_ONE}`,
      username: provisioning.mqttUsernameForRoom(ROOM_ONE),
      password: provisioning.generateMqttPassword()
    };
    const boardTwo = {
      roomId: ROOM_TWO,
      espId: `esp_${ROOM_TWO}`,
      username: provisioning.mqttUsernameForRoom(ROOM_TWO),
      password: provisioning.generateMqttPassword()
    };

    record('generated MQTT password is 32 characters', boardOne.password.length === 32,
      `length=${boardOne.password.length}`);

    await provisioning.provisionBoard(boardOne);
    await provisioning.provisionBoard(boardTwo);
    record('two board clients provisioned', true);

    const clientOne = await connectClient(boardOne.username, boardOne.password, `board-one-${process.pid}`);
    const clientTwo = await connectClient(boardTwo.username, boardTwo.password, `board-two-${process.pid}`);

    const ownTopic = `home-automation/esp/${boardOne.espId}/auth/response`;
    await subscribe(clientOne, ownTopic);
    await subscribe(shared, ownTopic);
    const ownMessage = nextMessage(clientOne, ownTopic);
    await publish(shared, ownTopic, 'own-ok');
    record('board can receive on its own esp topic', (await ownMessage) === 'own-ok');

    const ownPublishTopic = `home-automation/esp/${boardOne.espId}/auth`;
    await subscribe(shared, ownPublishTopic);
    const ownPublish = nextMessage(shared, ownPublishTopic);
    await publish(clientOne, ownPublishTopic, 'board-publish-ok');
    record('board can publish on its own esp topic', (await ownPublish) === 'board-publish-ok');

    const roomTopic = `home-automation/esp/room/${boardOne.roomId}/state-update`;
    await subscribe(clientOne, roomTopic);
    await subscribe(shared, roomTopic);
    const roomMessage = nextMessage(clientOne, roomTopic);
    await publish(shared, roomTopic, 'room-ok');
    record('board can receive room command topics', (await roomMessage) === 'room-ok');

    const otherPublishTopic = `home-automation/esp/${boardTwo.espId}/auth`;
    await subscribe(shared, otherPublishTopic);
    const otherPublishDenied = await expectNoMessage(
      shared,
      otherPublishTopic,
      () => publish(clientOne, otherPublishTopic, 'should-not-arrive')
    );
    record('board cannot publish on another board topic', otherPublishDenied);

    const otherRoomTopic = `home-automation/esp/room/${boardTwo.roomId}/state-update`;
    try {
      await subscribe(clientOne, otherRoomTopic);
    } catch {
      // A denied SUBACK is also acceptable; the message check below covers the
      // case where Mosquitto accepts the subscription but filters delivery.
    }
    const otherRoomDenied = await expectNoMessage(
      clientOne,
      otherRoomTopic,
      () => publish(shared, otherRoomTopic, 'should-not-arrive')
    );
    record('board cannot receive another room command topic', otherRoomDenied);

    // OTA topic boundaries: inbound request/diag only, outbound check/res only.
    const ownOtaReq = `home-automation/esp/${boardOne.espId}/ota/req`;
    const ownDiag = `home-automation/esp/${boardOne.espId}/diag`;
    const ownCheck = `home-automation/esp/${boardOne.espId}/ota/check`;
    const ownManifest = `home-automation/esp/${boardOne.espId}/ota/res/manifest`;
    const ownChunk = `home-automation/esp/${boardOne.espId}/ota/res/chunk`;
    await subscribe(shared, ownOtaReq);
    await subscribe(shared, ownDiag);
    const otaReqMessage = nextMessage(shared, ownOtaReq);
    await publish(clientOne, ownOtaReq, 'ota-request');
    const diagMessage = nextMessage(shared, ownDiag);
    await publish(clientOne, ownDiag, '{"fw":"2.0.2","slot":"A"}');
    record('board can publish its own OTA request and diag topics',
      (await otaReqMessage) === 'ota-request' && (await diagMessage).includes('2.0.2'));

    await subscribe(clientOne, ownCheck);
    await subscribe(clientOne, ownManifest);
    await subscribe(clientOne, ownChunk);
    const checkMessage = nextMessage(clientOne, ownCheck);
    await publish(shared, ownCheck, '1');
    const manifestMessage = nextMessage(clientOne, ownManifest);
    await publish(shared, ownManifest, Buffer.alloc(120, 1));
    const chunkMessage = nextMessage(clientOne, ownChunk);
    await publish(shared, ownChunk, Buffer.from([0, 0, 0, 0, 9, 8, 7, 6]));
    record('board can subscribe to its own OTA check, manifest and chunk topics',
      (await checkMessage) === '1'
        && (await manifestMessage).length > 0
        && (await chunkMessage).length > 0);

    const otherOtaReq = `home-automation/esp/${boardTwo.espId}/ota/req`;
    const otherCheck = `home-automation/esp/${boardTwo.espId}/ota/check`;
    await subscribe(shared, otherOtaReq);
    await subscribe(shared, otherCheck);
    const crossBoardOtaPublishDenied = await expectNoMessage(
      shared,
      otherOtaReq,
      () => publish(clientOne, otherOtaReq, 'cross-board')
    );
    record('board cannot publish another board OTA request topic', crossBoardOtaPublishDenied);

    const ownCheckPublishDenied = await expectNoMessage(
      shared,
      ownCheck,
      () => publish(clientOne, ownCheck, 'forged-check')
    );
    record('board cannot publish server-to-board OTA check topic', ownCheckPublishDenied);

    let ownOtaSubscribeDenied = false;
    try {
      await subscribe(clientOne, ownOtaReq);
    } catch {
      ownOtaSubscribeDenied = true;
    }
    if (!ownOtaSubscribeDenied) {
      ownOtaSubscribeDenied = await expectNoMessage(
        clientOne,
        ownOtaReq,
        () => publish(shared, ownOtaReq, 'server-should-not-send')
      );
    }
    record('board cannot subscribe to OTA request/diag topics', ownOtaSubscribeDenied);

    let otherOtaSubscribeDenied = false;
    try {
      await subscribe(clientOne, otherCheck);
    } catch {
      otherOtaSubscribeDenied = true;
    }
    if (!otherOtaSubscribeDenied) {
      otherOtaSubscribeDenied = await expectNoMessage(
        clientOne,
        otherCheck,
        () => publish(shared, otherCheck, 'cross-board-check')
      );
    }
    record('board cannot subscribe to another board OTA topics', otherOtaSubscribeDenied);

    const rotatedPassword = provisioning.generateMqttPassword();
    await provisioning.ensureBoardPassword({ ...boardOne, password: rotatedPassword });
    record('old board password stops working after rotation',
      await expectConnectFailure(boardOne.username, boardOne.password, `old-board-${process.pid}`));
    const rotatedClient = await connectClient(boardOne.username, rotatedPassword, `new-board-${process.pid}`);
    record('new board password works after rotation', true);
    rotatedClient.end(true);

    await provisioning.deprovisionBoard({ roomId: boardTwo.roomId, username: boardTwo.username });
    record('deprovisioned board cannot connect',
      await expectConnectFailure(boardTwo.username, boardTwo.password, `gone-board-${process.pid}`));

    clientOne.end(true);
    clientTwo.end(true);
    shared.end(true);
  } finally {
    try { docker(['rm', '-f', CONTAINER]); } catch { /* ignore */ }
    try {
      docker([
        'run', '--rm',
        '-v', `${tempRoot}:/mnt`,
        '--entrypoint', 'chown',
        'eclipse-mosquitto:2.0.18',
        '-R', `${process.getuid()}:${process.getgid()}`, '/mnt'
      ]);
    } catch { /* ignore */ }
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

main()
  .then(() => {
    console.log(results.join('\n'));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch((error) => {
    console.error(error);
    console.log(results.join('\n'));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  });
