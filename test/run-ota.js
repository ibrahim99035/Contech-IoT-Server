/**
 * OTA server integration and protocol suite.
 *
 * Covers:
 *   - 18-byte request frame parsing (valid + wrong magic/length/type/slot)
 *   - 120-byte manifest parsing and ECDSA P-256 signature verification
 *   - admin-only upload/list/get/delete with strict JSON/manifest/bin checks
 *   - newest release selection per (hw_rev, slot), slot isolation, fallback
 *   - chunk offset arithmetic, short last chunk, max_len capping, byte fidelity
 *   - corrupted binary refusal
 *   - online trigger, offline pending trigger replayed once on diag
 *   - duplicate-trigger cooldown and duplicate manifest/check idempotence
 *   - session idle timeout and diag-based completion observation
 *   - board ACL publish/subscribe boundaries and QoS 1 / retain=false publishes
 *
 * Usage: npm run test:ota
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');

const PORT = 5105;
const MONGO = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_ota_test';
const PASSWORD = 'TestPass123!';
const OTA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'contech-ota-test-'));

process.env.MONGODB_URI = MONGO;
process.env.JWT_SECRET = 'ota_test_secret';
process.env.PORT = String(PORT);
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
process.env.MQTT_ENABLED = 'false';
process.env.ROOM_SECRET_GENERATION_ENABLED = 'false';
process.env.OTA_RELEASES_DIR = OTA_DIR;
delete process.env.OTA_MANIFEST_PUBLIC_KEY;
delete process.env.OTA_SESSION_IDLE_TIMEOUT_MS;
delete process.env.OTA_TRIGGER_COOLDOWN_MS;
delete process.env.OTA_PENDING_TRIGGER_TTL_MS;
delete process.env.OTA_PUBLISH_CONFIRM_TIMEOUT_MS;

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const OtaRelease = require('../src/models/OtaRelease');
const OtaRollbackTarget = require('../src/models/OtaRollbackTarget');
const OtaAlert = require('../src/models/OtaAlert');
const OtaPendingTrigger = require('../src/models/OtaPendingTrigger');
const { reconcileOtaStorage } = require('../src/services/otaReconciliation');
const { context, roomEspConnections } = require('../src/mqtt/context');
const { handleMessage } = require('../src/mqtt/messageRouter');
const { SUBSCRIPTIONS } = require('../src/mqtt/topics');
const { buildBoardAcls } = require('../src/services/mqttProvisioning');
const otaService = require('../src/services/otaService');
const otaPageHandler = require('../src/admin/otaPageHandler');
const protocol = require('../src/services/otaProtocol');
const swaggerSetup = require('../src/config/swagger');

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeImage(size, seed = 7) {
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) {
    buffer[i] = (i * 31 + seed) & 0xff;
  }
  return buffer;
}

function rawRequest(method, requestPath, bodyBuffer, token, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const headers = {
      ...extraHeaders,
      'Content-Length': bodyBuffer ? bodyBuffer.length : 0,
      Connection: 'close'
    };
    if (token) headers.Authorization = `Bearer ${token}`;
    const req = http.request(
      { hostname: '127.0.0.1', port: PORT, path: requestPath, method, headers },
      (res) => {
        let text = '';
        res.on('data', (chunk) => { text += chunk; });
        res.on('end', () => {
          let body = text;
          try { body = JSON.parse(text); } catch { /* leave text */ }
          resolve({ statusCode: res.statusCode, body, headers: res.headers });
        });
      }
    );
    req.on('error', reject);
    if (bodyBuffer && bodyBuffer.length) req.write(bodyBuffer);
    req.end();
  });
}

function buildMultipart(files) {
  const boundary = `----contechota${crypto.randomBytes(8).toString('hex')}`;
  const chunks = [];
  for (const file of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${file.field || 'files'}"; filename="${file.originalname}"\r\n` +
      'Content-Type: application/octet-stream\r\n\r\n'
    ));
    chunks.push(Buffer.isBuffer(file.buffer) ? file.buffer : Buffer.from(file.buffer));
    chunks.push(Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    buffer: Buffer.concat(chunks),
    headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` }
  };
}

async function uploadFiles(files, token) {
  const multipart = buildMultipart(files);
  return rawRequest('POST', '/admin/dashboard/ota/releases', multipart.buffer, token, multipart.headers);
}

async function callOtaPage(request, currentAdmin) {
  const captured = { statusCode: 200, body: null, calls: 0 };
  const response = {
    status(code) {
      captured.statusCode = code;
      return this;
    },
    json(payload) {
      captured.body = payload;
      captured.calls += 1;
      return this;
    }
  };
  const returned = await otaPageHandler({
    method: 'GET',
    fields: {},
    query: {},
    files: {},
    ...request
  }, response, { currentAdmin });
  return { ...captured, returned };
}

function writeUploadTempFiles(files, transform = (file) => file.buffer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'contech-ota-admin-'));
  const rawFiles = {};
  const paths = {};
  for (const file of files) {
    const filePath = path.join(dir, file.originalname);
    const buffer = transform(file);
    fs.writeFileSync(filePath, buffer);
    paths[file.field] = filePath;
    rawFiles[file.field] = { path: filePath, name: file.originalname, size: buffer.length };
  }
  return { dir, rawFiles, paths };
}

function derivePublicPoint(publicKey) {
  const jwk = publicKey.export({ format: 'jwk' });
  return Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(jwk.x, 'base64url'),
    Buffer.from(jwk.y, 'base64url')
  ]);
}

function makeKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const point = derivePublicPoint(publicKey);
  const derived = protocol.deriveKeyIdFromPoint(point);
  const pem = publicKey.export({ type: 'spki', format: 'pem' });
  return { publicKey, privateKey, point, keyId: derived.keyId, keyIdHex: derived.keyIdHex, pem };
}

function buildManifestBuffer({
  hwRev = 1,
  flags = 0,
  versionPacked,
  image,
  keyId,
  privateKey,
  corruptSignature = false
}) {
  const prefix = Buffer.alloc(56);
  Buffer.from('CTOTAM1\0', 'ascii').copy(prefix, 0);
  prefix.writeUInt32LE(keyId >>> 0, 8);
  prefix.writeUInt16LE(hwRev, 12);
  prefix.writeUInt16LE(flags, 14);
  prefix.writeUInt32LE(versionPacked >>> 0, 16);
  prefix.writeUInt32LE(image.length, 20);
  crypto.createHash('sha256').update(image).digest().copy(prefix, 24);
  let signature;
  if (privateKey) {
    signature = crypto.sign('sha256', prefix, {
      key: privateKey,
      dsaEncoding: 'ieee-p1363'
    });
  } else {
    signature = Buffer.alloc(64, 0);
  }
  if (signature.length !== 64) {
    throw new Error(`unexpected signature length ${signature.length}`);
  }
  if (corruptSignature) {
    signature = Buffer.from(signature);
    signature[0] ^= 0xff;
  }
  return Buffer.concat([prefix, signature]);
}

function makeRelease({
  baseName = 'fw',
  slot = 'A',
  jsonSlot = slot,
  version = { major: 2, minor: 0, patch: 3 },
  hwRev = 1,
  flags = 0,
  image = makeImage(4100),
  keyPair,
  keyIdOverride = null,
  privateKeyOverride = null,
  corruptSignature = false,
  jsonOverrides = {},
  jsonOmit = [],
  manifestBufferOverride = null,
  manifestNameOverride = null,
  binNameOverride = null,
  jsonNameOverride = null
}) {
  const versionPacked = protocol.packVersion(version.major, version.minor, version.patch);
  const sha256 = crypto.createHash('sha256').update(image).digest('hex');
  const keyId = keyIdOverride !== null ? keyIdOverride : keyPair.keyId;
  const manifest = manifestBufferOverride || buildManifestBuffer({
    hwRev,
    flags,
    versionPacked,
    image,
    keyId,
    privateKey: privateKeyOverride || keyPair.privateKey,
    corruptSignature
  });
  const metadata = {
    hw_rev: hwRev,
    slot: jsonSlot,
    version_packed: versionPacked,
    size: image.length,
    sha256,
    key_id: protocol.keyIdToHex(keyId),
    extra_unknown_field: 'ignored',
    ...jsonOverrides
  };
  for (const field of jsonOmit) delete metadata[field];
  return {
    baseName,
    slot,
    versionPacked,
    image,
    manifest,
    metadata,
    files: [
      { field: 'bin', originalname: binNameOverride || `${baseName}.bin`, buffer: image },
      { field: 'manifest', originalname: manifestNameOverride || `${baseName}.manifest`, buffer: manifest },
      { field: 'json', originalname: jsonNameOverride || `${baseName}.json`, buffer: Buffer.from(JSON.stringify(metadata)) }
    ]
  };
}

function makeManifestFrame({ slot = 0, hwRev = 1, versionPacked = 0x02000002 } = {}) {
  const frame = Buffer.alloc(18);
  Buffer.from('CTR1', 'ascii').copy(frame, 0);
  frame.writeUInt8(1, 4);
  frame.writeUInt8(slot, 5);
  frame.writeUInt16LE(hwRev, 6);
  frame.writeUInt32LE(versionPacked >>> 0, 8);
  frame.writeUInt32LE(0, 12);
  frame.writeUInt16LE(0, 16);
  return frame;
}

function makeChunkFrame({ slot = 0, hwRev = 1, versionPacked = 0x02000002, offset = 0, maxLen = 1024 } = {}) {
  const frame = Buffer.alloc(18);
  Buffer.from('CTR1', 'ascii').copy(frame, 0);
  frame.writeUInt8(2, 4);
  frame.writeUInt8(slot, 5);
  frame.writeUInt16LE(hwRev, 6);
  frame.writeUInt32LE(versionPacked >>> 0, 8);
  frame.writeUInt32LE(offset >>> 0, 12);
  frame.writeUInt16LE(maxLen, 16);
  return frame;
}

const published = [];

function installFakeBroker() {
  context.client = {
    connected: true,
    publish(topic, payload, options, callback) {
      const buffer = Buffer.isBuffer(payload) ? Buffer.from(payload) : Buffer.from(String(payload));
      published.push({ topic, payload: buffer, options: options || {} });
      if (typeof callback === 'function') callback(null);
      return true;
    }
  };
}

function clearPublished() {
  published.length = 0;
}

function publishedFor(topic) {
  return published.filter((entry) => entry.topic === topic);
}

function boardTopic(boardId, suffix) {
  return `home-automation/esp/${boardId}/${suffix}`;
}

async function inject(topic, payload) {
  await handleMessage(topic, Buffer.isBuffer(payload) ? payload : Buffer.from(payload));
}

async function main() {
  await startServer({ httpPort: PORT, mongoUri: MONGO });
  installFakeBroker();

  await Promise.all([
    User.deleteMany({}),
    Apartment.deleteMany({}),
    Room.deleteMany({}),
    OtaRelease.deleteMany({})
  ]);
  await otaService.resetOtaState();
  roomEspConnections.clear();

  const admin = await User.create({
    name: 'OTA Admin',
    email: 'ota-admin@test.com',
    password: PASSWORD,
    role: 'admin',
    active: true
  });
  const customer = await User.create({
    name: 'OTA Customer',
    email: 'ota-customer@test.com',
    password: PASSWORD,
    role: 'customer',
    active: true
  });
  const apartment = await Apartment.create({
    name: 'OTA Apartment',
    creator: customer._id
  });
  const roomA = await Room.create({
    name: 'OTA Room A',
    type: 'other',
    creator: customer._id,
    apartment: apartment._id,
    users: [customer._id]
  });
  const roomB = await Room.create({
    name: 'OTA Room B',
    type: 'other',
    creator: customer._id,
    apartment: apartment._id,
    users: [customer._id],
    esp_id: 'custom-ota-board-b'
  });
  const roomC = await Room.create({
    name: 'OTA Room C',
    type: 'other',
    creator: customer._id,
    apartment: apartment._id,
    users: [customer._id]
  });
  const roomD = await Room.create({
    name: 'OTA Room D',
    type: 'other',
    creator: customer._id,
    apartment: apartment._id,
    users: [customer._id]
  });

  const adminToken = jwt.sign({ id: admin._id.toString(), role: 'admin' }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const customerToken = jwt.sign({ id: customer._id.toString(), role: 'customer' }, process.env.JWT_SECRET, { expiresIn: '1h' });

  const keyPair = makeKeyPair();

  // ── 1. Protocol codec ────────────────────────────────────────────────────
  const workedRequest = Buffer.from('435452310101010002000002000000000000', 'hex');
  const parsedWorked = protocol.parseRequestFrame(workedRequest);
  record('worked example 18-byte request parses',
    workedRequest.length === 18
      && parsedWorked.valid
      && parsedWorked.type === 1
      && parsedWorked.slot === 1
      && parsedWorked.slotLabel === 'B'
      && parsedWorked.hwRev === 1
      && parsedWorked.version === 0x02000002
      && parsedWorked.offset === 0
      && parsedWorked.maxLen === 0);

  const badMagic = Buffer.from(workedRequest);
  badMagic[0] = 0x58;
  record('wrong request magic, length, type and slot are invalid',
    !protocol.parseRequestFrame(badMagic).valid
      && !protocol.parseRequestFrame(workedRequest.subarray(0, 17)).valid
      && !protocol.parseRequestFrame(Buffer.concat([workedRequest, Buffer.from([0])])).valid
      && !(() => { const b = Buffer.from(workedRequest); b[4] = 3; return protocol.parseRequestFrame(b).valid; })()
      && !(() => { const b = Buffer.from(workedRequest); b[5] = 2; return protocol.parseRequestFrame(b).valid; })());

  const parsedChunk = protocol.parseRequestFrame(makeChunkFrame({ offset: 1024, maxLen: 768 }));
  record('chunk request offsets and max_len parse little-endian',
    parsedChunk.valid
      && parsedChunk.type === 2
      && parsedChunk.offset === 1024
      && parsedChunk.maxLen === 768);

  record('packed version helpers match the firmware format',
    protocol.packVersion(2, 0, 3) === 0x02000003
      && protocol.formatVersion(0x02000003) === '2.0.3'
      && protocol.parseVersionString('2.0.3') === 0x02000003
      && protocol.parseVersionString('2.0.3.1') === null);

  record('slot and key id canonical forms parse strictly',
    protocol.parseSlotValue('A') === 0
      && protocol.parseSlotValue('B') === 1
      && protocol.parseSlotValue(0) === 0
      && protocol.parseSlotValue(1) === 1
      && protocol.parseSlotValue('0') === null
      && protocol.parseSlotValue('C') === null
      && protocol.parseKeyId('8c1e8035') === 0x8c1e8035
      && protocol.parseKeyId(0x8c1e8035) === 0x8c1e8035
      && protocol.parseKeyId('xyz') === null);

  const exampleImage = makeImage(500848, 3);
  const exampleManifest = buildManifestBuffer({
    versionPacked: 0x02000003,
    image: exampleImage,
    keyId: 0x8c1e8035,
    privateKey: keyPair.privateKey
  });
  const parsedExampleManifest = protocol.parseManifest(exampleManifest);
  record('manifest wire layout decodes key_id little-endian and 120-byte structure',
    exampleManifest.length === 120
      && exampleManifest.subarray(0, 8).toString('ascii') === 'CTOTAM1\0'
      && exampleManifest.readUInt32LE(8) === 0x8c1e8035
      && exampleManifest.subarray(8, 12).toString('hex') === '35801e8c'
      && parsedExampleManifest.valid
      && parsedExampleManifest.keyIdHex === '8c1e8035'
      && parsedExampleManifest.size === 500848
      && parsedExampleManifest.versionPacked === 0x02000003
      && parsedExampleManifest.sha256Hex === crypto.createHash('sha256').update(exampleImage).digest('hex'));

  const flagManifest = Buffer.from(exampleManifest);
  flagManifest.writeUInt16LE(0x0002, 14);
  record('manifest rejects non-zero unknown flag bits and wrong length',
    !protocol.parseManifest(flagManifest).valid
      && !protocol.parseManifest(exampleManifest.subarray(0, 119)).valid
      && !protocol.parseManifest(Buffer.concat([exampleManifest, Buffer.from([0])])).valid);

  const chunkPayload = protocol.buildChunkPayload(2048, Buffer.from([1, 2, 3, 4]));
  const parsedChunkPayload = protocol.parseChunkPayload(chunkPayload);
  record('chunk payload is 4-byte LE offset followed by image bytes',
    chunkPayload.length === 8
      && chunkPayload.readUInt32LE(0) === 2048
      && parsedChunkPayload.valid
      && parsedChunkPayload.offset === 2048
      && parsedChunkPayload.data.equals(Buffer.from([1, 2, 3, 4])));

  record('subscriptions include OTA request and diag topics',
    SUBSCRIPTIONS.some((entry) => entry.topic === 'home-automation/esp/+/ota/req')
      && SUBSCRIPTIONS.some((entry) => entry.topic === 'home-automation/esp/+/diag'));

  const savedNodeEnv = process.env.NODE_ENV;
  const savedApiDocsFlag = process.env.API_DOCS_ENABLED;
  process.env.NODE_ENV = 'deployment';
  delete process.env.API_DOCS_ENABLED;
  const docsDisabledInDeployment = swaggerSetup.isApiDocsEnabled() === false;
  process.env.NODE_ENV = 'production';
  const docsDisabledInProduction = swaggerSetup.isApiDocsEnabled() === false;
  process.env.NODE_ENV = 'test';
  process.env.API_DOCS_ENABLED = 'false';
  const docsDisabledByOverride = swaggerSetup.isApiDocsEnabled() === false;
  process.env.NODE_ENV = savedNodeEnv;
  if (savedApiDocsFlag === undefined) delete process.env.API_DOCS_ENABLED;
  else process.env.API_DOCS_ENABLED = savedApiDocsFlag;
  record('Swagger /api-docs is disabled in deployment/production and by explicit override',
    docsDisabledInDeployment && docsDisabledInProduction && docsDisabledByOverride);

  // ── 2. Admin auth ────────────────────────────────────────────────────────
  let response = await request(PORT, 'GET', '/admin/dashboard/ota/releases', null, null);
  let statusResponse;
  record('OTA admin endpoints require authentication', response.statusCode === 401);
  response = await request(PORT, 'GET', '/admin/dashboard/ota/releases', null, customerToken);
  record('OTA admin endpoints reject non-admin users', response.statusCode === 403);
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', { roomId: roomA._id.toString() }, customerToken);
  record('OTA trigger rejects non-admin users', response.statusCode === 403);
  response = await request(PORT, 'GET', '/admin/dashboard/ota/releases', null, adminToken);
  record('OTA admin can list releases', response.statusCode === 200 && Array.isArray(response.body.data));

  // ── 3. Upload validation ─────────────────────────────────────────────────
  const keyRequiredRelease = makeRelease({
    baseName: 'fw-key-required',
    slot: 'A',
    version: { major: 2, minor: 0, patch: 1 },
    image: makeImage(128, 8),
    keyPair
  });
  response = await uploadFiles(keyRequiredRelease.files, adminToken);
  record('upload fails closed when OTA_MANIFEST_PUBLIC_KEY is not configured',
    response.statusCode === 503
      && response.body.code === 'OTA_MANIFEST_PUBLIC_KEY_MISSING'
      && (await OtaRelease.countDocuments({})) === 0,
    `status=${response.statusCode} body=${JSON.stringify(response.body).slice(0, 160)}`);

  process.env.OTA_MANIFEST_PUBLIC_KEY = 'not-a-valid-public-key';
  response = await uploadFiles(keyRequiredRelease.files, adminToken);
  record('upload rejects a malformed configured OTA_MANIFEST_PUBLIC_KEY',
    response.statusCode === 500
      && response.body.code === 'OTA_MANIFEST_PUBLIC_KEY_INVALID'
      && (await OtaRelease.countDocuments({})) === 0,
    `status=${response.statusCode} body=${JSON.stringify(response.body).slice(0, 160)}`);

  process.env.OTA_MANIFEST_PUBLIC_KEY = keyPair.pem;

  const releaseA = makeRelease({
    slot: 'A',
    version: { major: 2, minor: 0, patch: 3 },
    image: makeImage(4100, 11),
    keyPair
  });
  response = await uploadFiles(releaseA.files, adminToken);
  record('valid signed .bin/.manifest/.json upload succeeds',
    response.statusCode === 201
      && response.body.success === true
      && response.body.data.version === '2.0.3'
      && response.body.data.slot === 'A'
      && response.body.data.hw_rev === 1
      && response.body.data.size === 4100
      && response.body.data.sha256 === releaseA.metadata.sha256
      && response.body.data.key_id === keyPair.keyIdHex,
    `status=${response.statusCode} body=${JSON.stringify(response.body).slice(0, 180)}`);
  const releaseAId = response.body.data && response.body.data.id;

  response = await uploadFiles(releaseA.files, adminToken);
  record('duplicate (hw_rev, slot, version) upload is rejected with 409', response.statusCode === 409);

  // No release exists for slot B yet: a slot B manifest request must get silence.
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  record('no release for exact (hw_rev, slot) produces no response',
    publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest')).length === 0);

  // Upload validation failures.
  response = await uploadFiles([releaseA.files[0], releaseA.files[1]], adminToken);
  record('upload with missing file is rejected', response.statusCode === 400);

  const mismatchBase = makeRelease({
    baseName: 'fw',
    version: { major: 2, minor: 0, patch: 9 },
    image: makeImage(128, 4),
    keyPair
  });
  mismatchBase.files[2] = { field: 'json', originalname: 'other.json', buffer: mismatchBase.files[2].buffer };
  response = await uploadFiles(mismatchBase.files, adminToken);
  record('upload with mismatched base names is rejected', response.statusCode === 400);

  const unsupportedExt = makeRelease({
    baseName: 'fw',
    version: { major: 2, minor: 0, patch: 8 },
    image: makeImage(128, 5),
    keyPair
  });
  unsupportedExt.files[0] = { field: 'bin', originalname: 'fw.elf', buffer: unsupportedExt.files[0].buffer };
  response = await uploadFiles(unsupportedExt.files, adminToken);
  record('upload with unsupported extension is rejected', response.statusCode === 400);

  const badMagicRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 7 },
    image: makeImage(128, 6),
    keyPair
  });
  badMagicRelease.files[1].buffer = Buffer.alloc(120, 0);
  response = await uploadFiles(badMagicRelease.files, adminToken);
  record('upload with malformed manifest magic is rejected', response.statusCode === 400);

  const unalignedImage = makeImage(4101, 7);
  const unalignedRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 6 },
    image: unalignedImage,
    keyPair,
    jsonOverrides: { size: unalignedImage.length }
  });
  response = await uploadFiles(unalignedRelease.files, adminToken);
  record('upload with non-multiple-of-4 image size is rejected', response.statusCode === 400);

  const tooBigImage = makeImage(520196, 8);
  const tooBigRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 6 },
    image: tooBigImage,
    keyPair,
    jsonOverrides: { size: tooBigImage.length }
  });
  response = await uploadFiles(tooBigRelease.files, adminToken);
  record('upload of 520,196 bytes is rejected',
    response.statusCode === 400 && response.body.code === 'OTA_IMAGE_TOO_LARGE');

  const sizeMismatchRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 5 },
    image: makeImage(256, 9),
    keyPair
  });
  sizeMismatchRelease.files[0].buffer = makeImage(260, 9);
  response = await uploadFiles(sizeMismatchRelease.files, adminToken);
  record('upload with binary length not matching manifest is rejected', response.statusCode === 400);

  const hashMismatchRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 5 },
    image: makeImage(256, 10),
    keyPair
  });
  const tamperedUploadImage = Buffer.from(hashMismatchRelease.image);
  tamperedUploadImage[0] ^= 0xff;
  hashMismatchRelease.files[0].buffer = tamperedUploadImage;
  response = await uploadFiles(hashMismatchRelease.files, adminToken);
  record('upload whose binary no longer matches manifest SHA-256 is rejected',
    response.statusCode === 400 && response.body.code === 'OTA_IMAGE_HASH_MISMATCH');

  for (const field of ['hw_rev', 'slot', 'version_packed', 'size', 'sha256', 'key_id']) {
    const missingFieldRelease = makeRelease({
      version: { major: 2, minor: 0, patch: 4 },
      image: makeImage(64, 12),
      keyPair,
      jsonOmit: [field]
    });
    response = await uploadFiles(missingFieldRelease.files, adminToken);
    record(`upload missing critical JSON field ${field} is rejected`, response.statusCode === 400);
  }

  const metadataMismatchCases = [
    ['hw_rev', { hw_rev: 1 }, { hw_rev: 2 }],
    ['version_packed', { version_packed: 0x02000004 }, { version_packed: 0x02000005 }],
    ['size', { size: 64 }, { size: 68 }],
    ['sha256', { sha256: '0'.repeat(64) }, { sha256: '1'.repeat(64) }],
    ['key_id', { key_id: keyPair.keyIdHex }, { key_id: '00000000' }]
  ];
  for (const [label, baseOverrides, badOverrides] of metadataMismatchCases) {
    const mismatchRelease = makeRelease({
      version: { major: 2, minor: 0, patch: 4 },
      image: makeImage(64, 13),
      keyPair,
      jsonOverrides: baseOverrides
    });
    const badMeta = { ...mismatchRelease.metadata, ...badOverrides };
    mismatchRelease.files[2].buffer = Buffer.from(JSON.stringify(badMeta));
    response = await uploadFiles(mismatchRelease.files, adminToken);
    record(`upload with mismatched JSON ${label} is rejected`, response.statusCode === 400);
  }

  const wrongHwRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 4 },
    image: makeImage(64, 14),
    keyPair,
    hwRev: 2
  });
  response = await uploadFiles(wrongHwRelease.files, adminToken);
  record('upload with unsupported hw_rev is rejected', response.statusCode === 400);

  const badFlagsRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 4 },
    image: makeImage(64, 15),
    keyPair,
    flags: 0x0002
  });
  response = await uploadFiles(badFlagsRelease.files, adminToken);
  record('upload with unknown manifest flag bits is rejected', response.statusCode === 400);

  const badSignatureRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 4 },
    image: makeImage(64, 16),
    keyPair,
    corruptSignature: true
  });
  response = await uploadFiles(badSignatureRelease.files, adminToken);
  record('upload with invalid manifest signature is rejected when public key configured',
    response.statusCode === 400 && response.body.code === 'OTA_SIGNATURE_INVALID');

  const wrongKeyRelease = makeRelease({
    version: { major: 2, minor: 0, patch: 4 },
    image: makeImage(64, 17),
    keyPair,
    keyIdOverride: 0x11223344
  });
  response = await uploadFiles(wrongKeyRelease.files, adminToken);
  record('upload whose key_id differs from configured environment key is rejected',
    response.statusCode === 400 && response.body.code === 'OTA_KEY_ID_MISMATCH');

  // Numeric key_id and numeric slot accepted, unknown fields ignored.
  const numericRelease = makeRelease({
    baseName: 'numeric',
    slot: 0,
    jsonSlot: 0,
    version: { major: 2, minor: 0, patch: 1 },
    image: makeImage(256, 18),
    keyPair,
    keyIdOverride: keyPair.keyId,
    jsonOverrides: { key_id: keyPair.keyId }
  });
  response = await uploadFiles(numericRelease.files, adminToken);
  record('upload accepts uint32 key_id, numeric slot and unknown metadata fields',
    response.statusCode === 201 && response.body.data.key_id === keyPair.keyIdHex,
    `status=${response.statusCode} body=${JSON.stringify(response.body).slice(0, 180)}`);
  const numericId = response.body.data && response.body.data.id;
  if (numericId) {
    response = await request(PORT, 'DELETE', `/admin/dashboard/ota/releases/${numericId}`, null, adminToken);
    record('admin can delete an uploaded release', response.statusCode === 200);
    response = await request(PORT, 'GET', `/admin/dashboard/ota/releases/${numericId}`, null, adminToken);
    record('deleted release is no longer returned', response.statusCode === 404);
  }

  // Even a structurally valid unsigned manifest must be rejected once the key
  // is removed, and no release metadata may be written.
  delete process.env.OTA_MANIFEST_PUBLIC_KEY;
  const unsignedRelease = makeRelease({
    baseName: 'unsigned',
    slot: 0,
    jsonSlot: 0,
    version: { major: 2, minor: 0, patch: 1 },
    image: makeImage(256, 19),
    keyPair,
    keyIdOverride: keyPair.keyId,
    jsonOverrides: { key_id: keyPair.keyId }
  });
  unsignedRelease.files[1].buffer = buildManifestBuffer({
    versionPacked: unsignedRelease.versionPacked,
    image: unsignedRelease.image,
    keyId: keyPair.keyId,
    privateKey: null
  });
  response = await uploadFiles(unsignedRelease.files, adminToken);
  record('unsigned upload is rejected fail-closed when the public key is missing',
    response.statusCode === 503
      && response.body.code === 'OTA_MANIFEST_PUBLIC_KEY_MISSING'
      && (await OtaRelease.countDocuments({ version_packed: unsignedRelease.versionPacked })) === 0,
    `status=${response.statusCode} body=${JSON.stringify(response.body).slice(0, 160)}`);

  // Re-enable key verification for remaining valid uploads.
  process.env.OTA_MANIFEST_PUBLIC_KEY = keyPair.pem;

  // Upload slot B release (different size) and an older A release for fallback.
  const releaseB = makeRelease({
    baseName: 'fw-b',
    slot: 'B',
    version: { major: 2, minor: 0, patch: 4 },
    image: makeImage(2600, 21),
    keyPair
  });
  response = await uploadFiles(releaseB.files, adminToken);
  record('slot B release upload succeeds', response.statusCode === 201 && response.body.data.slot === 'B');
  const releaseBId = response.body.data && response.body.data.id;

  const releaseAOld = makeRelease({
    baseName: 'fw-a-old',
    slot: 'A',
    version: { major: 2, minor: 0, patch: 2 },
    image: makeImage(132, 22),
    keyPair
  });
  response = await uploadFiles(releaseAOld.files, adminToken);
  record('older slot A release upload succeeds for fallback selection', response.statusCode === 201);
  const releaseAOldId = response.body.data && response.body.data.id;

  response = await request(PORT, 'GET', '/admin/dashboard/ota/releases?slot=B', null, adminToken);
  record('release list filters by slot', response.statusCode === 200 && response.body.data.length === 1
    && response.body.data[0].id === releaseBId);

  // ── 4. Slot selection, manifest answer and signature verification ────────
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000003 })
  );
  const equalVersionStatus = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomA._id}`, null, adminToken
  );
  const equalManifest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('board already running the selected version is still served the manifest',
    equalManifest.length === 1
      && equalManifest[0].payload.equals(releaseA.manifest)
      && equalVersionStatus.body.data.sessions.length === 1);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000004 })
  );
  const downgradeStatus = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomA._id}`, null, adminToken
  );
  const downgradeManifest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('board running a newer version is still served the latest release regardless of downgrade flag',
    downgradeManifest.length === 1
      && downgradeManifest[0].payload.equals(releaseA.manifest)
      && downgradeStatus.body.data.sessions.length === 1);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  const manifestPublishesA = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  const servedManifestA = manifestPublishesA[0] && manifestPublishesA[0].payload;
  record('slot A manifest request receives the exact 120-byte slot A manifest',
    manifestPublishesA.length === 1
      && servedManifestA.length === 120
      && servedManifestA.equals(releaseA.manifest)
      && manifestPublishesA[0].options.qos === 1
      && manifestPublishesA[0].options.retain === false);

  const parsedServedA = protocol.parseManifest(servedManifestA);
  record('served manifest ECDSA P-256 signature verifies against the public key',
    parsedServedA.valid
      && protocol.verifyManifestSignature(parsedServedA, protocol.loadOtaPublicKey()));

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  const manifestPublishesB = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('slot B request is answered with the slot B manifest, not slot A',
    manifestPublishesB.length === 1
      && manifestPublishesB[0].payload.equals(releaseB.manifest)
      && !manifestPublishesB[0].payload.equals(releaseA.manifest));

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000005 })
  );
  const slotBNewerManifest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('slot B newer-version board is still served the slot B manifest',
    slotBNewerManifest.length === 1
      && slotBNewerManifest[0].payload.equals(releaseB.manifest));

  // Custom persisted board id and legacy alias.
  clearPublished();
  await inject(
    boardTopic(roomB.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  record('custom persisted esp_id resolves room and serves OTA on its own topic tree',
    publishedFor(boardTopic(roomB.esp_id, 'ota/res/manifest')).length === 1);
  clearPublished();
  await inject(
    boardTopic(`esp_${roomB._id}`, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  record('legacy alias is ignored for a room with a custom esp_id', published.length === 0);

  clearPublished();
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 2, versionPacked: 0x02000002 })
  );
  record('unsupported hw_rev request is answered with silence', published.length === 0);

  // Malformed frames ignored silently.
  clearPublished();
  const malformedFrames = [];
  const wrongMagic = makeManifestFrame();
  wrongMagic[0] = 0x00;
  malformedFrames.push(wrongMagic);
  malformedFrames.push(makeManifestFrame().subarray(0, 17));
  const badType = makeManifestFrame();
  badType[4] = 9;
  malformedFrames.push(badType);
  for (const frame of malformedFrames) {
    await inject(boardTopic(roomA.esp_id, 'ota/req'), frame);
  }
  record('malformed OTA request frames are ignored with no error response', published.length === 0);

  // Duplicate manifest request reuses one session (idempotent manifest retry).
  clearPublished();
  await otaService.resetOtaState();
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  const statusAfterDuplicateManifest = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  const sessionsC = statusAfterDuplicateManifest.body.data.sessions;
  record('duplicate manifest requests reuse a single active session',
    publishedFor(boardTopic(roomC.esp_id, 'ota/res/manifest')).length === 2
      && sessionsC.length === 1
      && sessionsC[0].manifestRequests === 2);

  // ── 5. Chunk arithmetic and byte fidelity ────────────────────────────────
  // Start a fresh session on roomA for slot A.
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  const chunks = [];
  for (let offset = 0; offset < releaseA.image.length; offset += 1024) {
    clearPublished();
    await inject(
      boardTopic(roomA.esp_id, 'ota/req'),
      makeChunkFrame({ slot: 0, hwRev: 1, offset, maxLen: 1024 })
    );
    const chunkPublishes = publishedFor(boardTopic(roomA.esp_id, 'ota/res/chunk'));
    if (chunkPublishes.length !== 1) {
      record(`chunk at offset ${offset} publishes exactly once`, false, `count=${chunkPublishes.length}`);
      break;
    }
    const entry = chunkPublishes[0];
    const parsed = protocol.parseChunkPayload(entry.payload);
    const expectedLength = Math.min(1024, releaseA.image.length - offset);
    const ok = entry.options.qos === 1
      && entry.options.retain === false
      && entry.payload.readUInt32LE(0) === offset
      && parsed.valid
      && parsed.offset === offset
      && parsed.data.length === expectedLength
      && parsed.data.length <= 1024
      && parsed.data.equals(releaseA.image.subarray(offset, offset + expectedLength));
    if (!ok) {
      record(`chunk at offset ${offset} matches requested offset and bytes`, false);
    }
    chunks.push({ offset, data: parsed.valid ? parsed.data : Buffer.alloc(0) });
  }
  const assembled = Buffer.concat(chunks.map((chunk) => chunk.data));
  record('chunk sequence covers the image exactly once with a short last chunk',
    assembled.length === releaseA.image.length
      && assembled.equals(releaseA.image)
      && chunks.length === Math.ceil(releaseA.image.length / 1024)
      && chunks[chunks.length - 1].data.length === releaseA.image.length % 1024,
    `chunks=${chunks.length} last=${chunks.length ? chunks[chunks.length - 1].data.length : 0}`);
  record('concatenated chunks hash to the manifest SHA-256',
    crypto.createHash('sha256').update(assembled).digest('hex') === parsedServedA.sha256Hex);

  // max_len cap / smaller request / out-of-range / no-session / slot mismatch.
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 0, hwRev: 1, offset: 0, maxLen: 512 })
  );
  let chunkPub = publishedFor(boardTopic(roomA.esp_id, 'ota/res/chunk'));
  record('chunk respects a smaller max_len',
    chunkPub.length === 1
      && protocol.parseChunkPayload(chunkPub[0].payload).data.length === 512);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 0, hwRev: 1, offset: 0, maxLen: 2000 })
  );
  chunkPub = publishedFor(boardTopic(roomA.esp_id, 'ota/res/chunk'));
  record('chunk is capped at 1024 image bytes even if max_len is larger',
    chunkPub.length === 1
      && protocol.parseChunkPayload(chunkPub[0].payload).data.length === 1024
      && chunkPub[0].payload.length <= 1028);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 0, hwRev: 1, offset: 0, maxLen: 0 })
  );
  record('chunk with max_len 0 is answered with silence', published.length === 0);

  clearPublished();
  for (const offset of [releaseA.image.length, releaseA.image.length + 4, 0xfffffff0]) {
    await inject(
      boardTopic(roomA.esp_id, 'ota/req'),
      makeChunkFrame({ slot: 0, hwRev: 1, offset, maxLen: 1024 })
    );
  }
  record('chunk requests at or past the end are answered with silence', published.length === 0);

  clearPublished();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 0, hwRev: 1, offset: 0, maxLen: 1024 })
  );
  record('chunk request with no active session is answered with silence', published.length === 0);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 1, hwRev: 1, offset: 0, maxLen: 1024 })
  );
  record('chunk request for a different slot than the active session is ignored', published.length === 0);

  // Verify slot B chunk bytes too (small image, 3 chunks).
  clearPublished();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  const bChunks = [];
  for (let offset = 0; offset < releaseB.image.length; offset += 1024) {
    clearPublished();
    await inject(
      boardTopic(roomD.esp_id, 'ota/req'),
      makeChunkFrame({ slot: 1, hwRev: 1, offset, maxLen: 1024 })
    );
    const entry = publishedFor(boardTopic(roomD.esp_id, 'ota/res/chunk'))[0];
    if (entry) bChunks.push(protocol.parseChunkPayload(entry.payload).data);
  }
  record('slot B serves its own binary bytes',
    Buffer.concat(bChunks).equals(releaseB.image));

  // ── 6. Triggers, cooldown and offline diag replay ────────────────────────
  clearPublished();
  await otaService.resetOtaState();
  roomEspConnections.clear();
  roomEspConnections.set(String(roomA._id), new Set([roomA.esp_id]));
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomId: roomA._id.toString()
  }, adminToken);
  const onlineTrigger = response.body.data && response.body.data.results[0];
  const checkTopicA = boardTopic(roomA.esp_id, 'ota/check');
  const firstCheckPublishes = publishedFor(checkTopicA);
  record('online room trigger publishes check immediately on its effective board topic',
    response.statusCode === 200
      && onlineTrigger.status === 'triggered'
      && onlineTrigger.published === true
      && firstCheckPublishes.length === 1
      && firstCheckPublishes[0].options.qos === 1
      && firstCheckPublishes[0].options.retain === false);

  clearPublished();
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomId: roomA._id.toString()
  }, adminToken);
  const reusedTrigger = response.body.data && response.body.data.results[0];
  record('duplicate trigger within cooldown reuses the existing trigger and publishes nothing',
    response.statusCode === 200
      && reusedTrigger.status === 'reused'
      && reusedTrigger.triggerId === onlineTrigger.triggerId
      && publishedFor(checkTopicA).length === 0);

  // Broker confirmation: trigger must wait for the QoS 1 publish callback and
  // must not report success when the broker rejects the publish.
  clearPublished();
  await otaService.resetOtaState();
  roomEspConnections.clear();
  roomEspConnections.set(String(roomA._id), new Set([roomA.esp_id]));
  const originalFakePublish = context.client.publish;
  let heldPublishCallback = null;
  context.client.publish = (topic, payload, options, callback) => {
    const buffer = Buffer.isBuffer(payload) ? Buffer.from(payload) : Buffer.from(String(payload));
    published.push({ topic, payload: buffer, options: options || {} });
    heldPublishCallback = callback;
    return true;
  };
  let triggerRequestSettled = false;
  const pendingTriggerRequest = request(
    PORT,
    'POST',
    '/admin/dashboard/ota/trigger',
    { roomId: roomA._id.toString() },
    adminToken
  ).then((res) => {
    triggerRequestSettled = true;
    return res;
  });
  await sleep(80);
  const waitedForConfirmation = !triggerRequestSettled && typeof heldPublishCallback === 'function';
  if (typeof heldPublishCallback === 'function') heldPublishCallback(null);
  response = await pendingTriggerRequest;
  record('online trigger waits for broker PUBACK before reporting success',
    waitedForConfirmation
      && response.statusCode === 200
      && response.body.data.results[0].status === 'triggered'
      && response.body.data.results[0].published === true
      && publishedFor(checkTopicA).length === 1);

  clearPublished();
  await otaService.resetOtaState();
  roomEspConnections.set(String(roomA._id), new Set([roomA.esp_id]));
  roomEspConnections.set(String(roomD._id), new Set([roomD.esp_id]));
  context.client.publish = (topic, payload, options, callback) => {
    const buffer = Buffer.isBuffer(payload) ? Buffer.from(payload) : Buffer.from(String(payload));
    published.push({ topic, payload: buffer, options: options || {} });
    if (topic === checkTopicA) callback(new Error('broker rejected publish'));
    else callback(null);
    return true;
  };
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomIds: [roomA._id.toString(), roomD._id.toString()]
  }, adminToken);
  const failedResultA = response.body.data
    && response.body.data.results.find((entry) => entry.roomId === roomA._id.toString());
  const succeededResultD = response.body.data
    && response.body.data.results.find((entry) => entry.roomId === roomD._id.toString());
  const checkTopicD = boardTopic(roomD.esp_id, 'ota/check');
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomA._id}`, null, adminToken
  );
  record('one failed publish reports mqtt_unavailable and the batch continues',
    response.statusCode === 200
      && failedResultA
      && failedResultA.status === 'mqtt_unavailable'
      && failedResultA.published === false
      && succeededResultD
      && succeededResultD.status === 'triggered'
      && succeededResultD.published === true
      && publishedFor(checkTopicD).length === 1
      && statusResponse.body.data.observations[0].lastError
      && statusResponse.body.data.observations[0].lastError.code === 'OTA_MQTT_UNAVAILABLE');

  clearPublished();
  await otaService.resetOtaState();
  context.client.publish = originalFakePublish;
  // Presence is a signal, not a gate: trigger publishes immediately even for
  // an offline room; pending state is armed only after the request window.
  process.env.OTA_TRIGGER_REQUEST_WINDOW_MS = '80';
  clearPublished();
  roomEspConnections.clear();
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomIds: [roomB._id.toString(), roomA._id.toString(), '64b000000000000000000099']
  }, adminToken);
  const batchResults = response.body.data.results;
  const triggerResultB = batchResults.find((entry) => entry.roomId === roomB._id.toString());
  const checkTopicB = boardTopic(roomB.esp_id, 'ota/check');
  record('offline room trigger still publishes ota/check immediately',
    response.statusCode === 200
      && triggerResultB
      && triggerResultB.status === 'triggered'
      && triggerResultB.published === true
      && triggerResultB.online === false
      && Boolean(triggerResultB.awaitingUntil)
      && publishedFor(checkTopicB).length === 1
      && publishedFor(checkTopicB)[0].options.qos === 1
      && publishedFor(checkTopicB)[0].options.retain === false
      && batchResults.some((entry) => entry.roomId === '64b000000000000000000099' && entry.status === 'not_found'));

  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomB._id}`, null, adminToken
  );
  record('trigger awaits the request window before arming pending state',
    statusResponse.statusCode === 200
      && statusResponse.body.data.pendingTriggers.length === 0
      && statusResponse.body.data.recentTriggers.length === 1
      && statusResponse.body.data.recentTriggers[0].phase === 'awaiting_request'
      && Boolean(statusResponse.body.data.recentTriggers[0].awaitingUntil));

  await sleep(120);
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomB._id}`, null, adminToken
  );
  const storedPendingB = await OtaPendingTrigger.findOne({ roomId: String(roomB._id) }).lean();
  record('status shows pending trigger armed after request window and persisted with an expiry',
    statusResponse.statusCode === 200
      && statusResponse.body.data.pendingTriggers.length === 1
      && statusResponse.body.data.pendingTriggers[0].triggerId === triggerResultB.triggerId
      && statusResponse.body.data.pendingTriggers[0].expiresAt
      && storedPendingB
      && storedPendingB.triggerId === triggerResultB.triggerId
      && storedPendingB.expiresAt.getTime() > Date.now());

  await otaService.reloadOtaState();
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomB._id}`, null, adminToken
  );
  record('pending trigger survives a runtime state reload',
    statusResponse.statusCode === 200
      && statusResponse.body.data.pendingTriggers.length === 1
      && statusResponse.body.data.pendingTriggers[0].triggerId === triggerResultB.triggerId);

  clearPublished();
  process.env.OTA_TRIGGER_REQUEST_WINDOW_MS = '5000';
  const diagB = { fw: '2.0.2', slot: 'A', hw: 1, ota: 'idle', reset: 'poweron', uptime: 12, rssi: -50 };
  await otaService.recordBoardAuthentication({ roomId: String(roomB._id), boardId: roomB.esp_id });
  await inject(boardTopic(roomB.esp_id, 'diag'), JSON.stringify(diagB));
  const replayed = publishedFor(checkTopicB);
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomB._id}`, null, adminToken
  );
  record('dead session: first diag after auth replays pending check once and consumes pending',
    replayed.length === 1
      && replayed[0].options.qos === 1
      && replayed[0].options.retain === false
      && statusResponse.body.data.pendingTriggers.length === 0);

  clearPublished();
  await inject(boardTopic(roomB.esp_id, 'diag'), JSON.stringify(diagB));
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomB._id}`, null, adminToken
  );
  record('second diag in the same auth epoch does not replay the trigger',
    publishedFor(checkTopicB).length === 0
      && statusResponse.body.data.pendingTriggers.length === 0
      && statusResponse.body.data.observations[0].lastDiag.fw === '2.0.2'
      && statusResponse.body.data.observations[0].lastDiag.slot === 'A');

  // Duplicate trigger for pending offline room within cooldown is reused.
  clearPublished();
  process.env.OTA_TRIGGER_REQUEST_WINDOW_MS = '80';
  await otaService.resetOtaState();
  roomEspConnections.clear();
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomId: roomC._id.toString()
  }, adminToken);
  const pendingC = response.body.data.results[0];
  await sleep(120);
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomId: roomC._id.toString()
  }, adminToken);
  record('duplicate offline trigger returns the existing trigger and keeps one pending per room',
    statusResponse.body.data.pendingTriggers.length === 1
      && response.body.data.results[0].status === 'reused'
      && response.body.data.results[0].triggerId === pendingC.triggerId
      && (await OtaPendingTrigger.countDocuments({ roomId: String(roomC._id) })) === 1);

  // Pending triggers expire and are not replayed after their TTL.
  process.env.OTA_TRIGGER_REQUEST_WINDOW_MS = '30';
  process.env.OTA_PENDING_TRIGGER_TTL_MS = '60';
  await otaService.resetOtaState();
  roomEspConnections.clear();
  clearPublished();
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomId: roomC._id.toString()
  }, adminToken);
  const expiringTriggerC = response.body.data.results[0];
  await sleep(50);
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  const expiringPendingC = statusResponse.body.data.pendingTriggers[0];
  await sleep(90);
  clearPublished();
  await inject(boardTopic(roomC.esp_id, 'diag'), JSON.stringify({
    fw: '2.0.2', slot: 'A', hw: 1, ota: 'idle'
  }));
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  record('expired pending trigger is pruned and not replayed on diag',
    expiringTriggerC.status === 'triggered'
      && expiringPendingC
      && expiringPendingC.expiresAt
      && publishedFor(boardTopic(roomC.esp_id, 'ota/check')).length === 0
      && statusResponse.body.data.pendingTriggers.length === 0
      && (await OtaPendingTrigger.countDocuments({ roomId: String(roomC._id) })) === 0);
  delete process.env.OTA_PENDING_TRIGGER_TTL_MS;
  delete process.env.OTA_TRIGGER_REQUEST_WINDOW_MS;
  await otaService.resetOtaState();
  roomEspConnections.clear();

  // ── 7. Diag completion is the only completion signal ─────────────────────
  // Ensure roomA has served release A fully (previous section did; status may
  // have been reset by resetOtaState above, so serve again quickly).
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  for (let offset = 0; offset < releaseA.image.length; offset += 1024) {
    await inject(
      boardTopic(roomA.esp_id, 'ota/req'),
      makeChunkFrame({ slot: 0, hwRev: 1, offset, maxLen: 1024 })
    );
  }

  await inject(boardTopic(roomA.esp_id, 'diag'), JSON.stringify({
    fw: '2.0.2', slot: 'A', hw: 1, ota: 'idle'
  }));
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomA._id}`, null, adminToken
  );
  record('diag with a non-matching fw does not mark completion or clear the active session',
    !statusResponse.body.data.observations[0].lastCompletion
      && statusResponse.body.data.sessions.length === 1);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 0, hwRev: 1, offset: 0, maxLen: 1024 })
  );
  const chunkAfterDiag = publishedFor(boardTopic(roomA.esp_id, 'ota/res/chunk'));
  record('active session keeps serving chunks after a non-completion diag',
    chunkAfterDiag.length === 1
      && protocol.parseChunkPayload(chunkAfterDiag[0].payload).data
        .equals(releaseA.image.subarray(0, 1024)));

  await inject(boardTopic(roomA.esp_id, 'diag'), JSON.stringify({
    fw: '2.0.3', slot: 'B', hw: 1, ota: 'idle'
  }));
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomA._id}`, null, adminToken
  );
  record('diag with matching fw but the wrong slot does not mark completion or clear session',
    !statusResponse.body.data.observations[0].lastCompletion
      && statusResponse.body.data.sessions.length === 1);
  await inject(boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 }));
  for (let offset = 0; offset < releaseA.image.length; offset += 1024) {
    await inject(
      boardTopic(roomA.esp_id, 'ota/req'),
      makeChunkFrame({ slot: 0, hwRev: 1, offset, maxLen: 1024 })
    );
  }

  await inject(boardTopic(roomA.esp_id, 'diag'), JSON.stringify({
    fw: '2.0.3', slot: 'A', hw: 1, ota: 'idle'
  }));
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomA._id}`, null, adminToken
  );
  const obsA = statusResponse.body.data.observations[0];
  record('diag fw matching the served release version marks completion and records slot',
    obsA.lastCompletion
      && obsA.lastCompletion.version === '2.0.3'
      && obsA.lastCompletion.reportedFw === '2.0.3'
      && obsA.lastCompletion.reportedSlot === 'A'
      && obsA.lastCompletion.releaseId === String(releaseAId)
      && obsA.lastServed.completed === true);

  record('diag clears the active transfer session for the room',
    statusResponse.body.data.sessions.length === 0);

  // ── 8. Session persistence and idle timeout ──────────────────────────────
  clearPublished();
  await otaService.resetOtaState();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomD._id}`, null, adminToken
  );
  const sessionBeforeTimeout = statusResponse.body.data.sessions[0];
  await otaService.reloadOtaState();
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomD._id}`, null, adminToken
  );
  const sessionAfterReload = statusResponse.body.data.sessions[0];
  clearPublished();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 1, hwRev: 1, offset: 0, maxLen: 1024 })
  );
  const chunkAfterReload = publishedFor(boardTopic(roomD.esp_id, 'ota/res/chunk'))[0];
  record('active transfer session survives a runtime state reload and serves chunks',
    Boolean(sessionBeforeTimeout)
      && sessionAfterReload
      && sessionAfterReload.id === sessionBeforeTimeout.id
      && chunkAfterReload
      && protocol.parseChunkPayload(chunkAfterReload.payload).data
        .equals(releaseB.image.subarray(0, 1024)));

  process.env.OTA_SESSION_IDLE_TIMEOUT_MS = '80';
  await sleep(130);
  clearPublished();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 1, hwRev: 1, offset: 0, maxLen: 1024 })
  );
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomD._id}`, null, adminToken
  );
  record('idle session expires and stops answering chunks',
    Boolean(sessionBeforeTimeout)
      && published.length === 0
      && statusResponse.body.data.sessions.length === 0);

  clearPublished();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomD._id}`, null, adminToken
  );
  const sessionAfterTimeout = statusResponse.body.data.sessions[0];
  record('a new manifest request after timeout starts a new session',
    Boolean(sessionAfterTimeout)
      && sessionBeforeTimeout
      && sessionAfterTimeout.id !== sessionBeforeTimeout.id);
  delete process.env.OTA_SESSION_IDLE_TIMEOUT_MS;
  await otaService.resetOtaState();

  // ── 9. Corrupted binary refusal and delete fallback ──────────────────────
  const storedReleaseA = await OtaRelease.findOne({ hw_rev: 1, slot: 0, version_packed: releaseA.versionPacked }).lean();
  const imagePath = path.join(OTA_DIR, storedReleaseA.storage_key, 'image.bin');
  const originalImage = fs.readFileSync(imagePath);
  const corruptedImage = Buffer.from(originalImage);
  corruptedImage[10] ^= 0xff;
  fs.writeFileSync(imagePath, corruptedImage);
  clearPublished();
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  record('corrupted binary is refused and never served',
    publishedFor(boardTopic(roomC.esp_id, 'ota/res/manifest')).length === 0
      && statusResponse.body.data.observations[0].lastError
      && statusResponse.body.data.observations[0].lastError.code === 'OTA_RELEASE_CORRUPTED');
  fs.writeFileSync(imagePath, originalImage);

  const manifestPath = path.join(OTA_DIR, storedReleaseA.storage_key, 'manifest.bin');
  const originalManifest = fs.readFileSync(manifestPath);
  const corruptedManifest = Buffer.from(originalManifest);
  corruptedManifest[100] ^= 0xff;
  fs.writeFileSync(manifestPath, corruptedManifest);
  clearPublished();
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  record('corrupted stored manifest is refused and never served',
    publishedFor(boardTopic(roomC.esp_id, 'ota/res/manifest')).length === 0);
  fs.writeFileSync(manifestPath, originalManifest);

  // Chunks are read from disk per request and the file identity is rechecked,
  // so tampering after the manifest was served is refused mid-transfer.
  clearPublished();
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  const sessionBeforeTamper = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  fs.writeFileSync(imagePath, corruptedImage);
  clearPublished();
  await inject(
    boardTopic(roomC.esp_id, 'ota/req'),
    makeChunkFrame({ slot: 0, hwRev: 1, offset: 0, maxLen: 1024 })
  );
  const sessionAfterTamper = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomC._id}`, null, adminToken
  );
  record('image changed after manifest success is refused and drops the session',
    sessionBeforeTamper.body.data.sessions.length === 1
      && publishedFor(boardTopic(roomC.esp_id, 'ota/res/chunk')).length === 0
      && sessionAfterTamper.body.data.sessions.length === 0
      && sessionAfterTamper.body.data.observations[0].lastError
      && sessionAfterTamper.body.data.observations[0].lastError.code === 'OTA_RELEASE_CORRUPTED');
  fs.writeFileSync(imagePath, originalImage);

  const releaseANew = makeRelease({
    baseName: 'fw-a-new',
    slot: 'A',
    version: { major: 2, minor: 0, patch: 5 },
    image: makeImage(264, 30),
    keyPair
  });
  response = await uploadFiles(releaseANew.files, adminToken);
  record('newer slot A release uploads', response.statusCode === 201);
  const releaseANewId = response.body.data.id;

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000003 })
  );
  let servedLatest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('newest release per (hw_rev, slot) is selected',
    servedLatest.length === 1
      && protocol.parseManifest(servedLatest[0].payload).versionPacked === releaseANew.versionPacked);

  response = await request(PORT, 'DELETE', `/admin/dashboard/ota/releases/${releaseANewId}`, null, adminToken);
  const newReleaseDir = path.join(OTA_DIR, (await OtaRelease.findById(releaseANewId)) ? 'missing' : 'missing');
  record('deleting the newest release succeeds and removes storage metadata',
    response.statusCode === 200
      && (await OtaRelease.findById(releaseANewId)) === null
      && !fs.existsSync(path.join(OTA_DIR, (await OtaRelease.findOne({ version_packed: releaseANew.versionPacked }).lean() || {}).storage_key || 'deleted-check')));
  // Verify the previous newest release is served again to an older board.
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  servedLatest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('deleting the newest release falls back to the next newest release',
    servedLatest.length === 1
      && servedLatest[0].payload.equals(releaseA.manifest));

  // Delete remaining old release so only the primary A remains.
  if (releaseAOldId) {
    response = await request(PORT, 'DELETE', `/admin/dashboard/ota/releases/${releaseAOldId}`, null, adminToken);
    record('older release delete succeeds', response.statusCode === 200);
  }
  void newReleaseDir;

  // Manifest allow-downgrade bit permits serving an older release to a board on
  // a newer version; a matching signed release is required.
  const releaseAllowDowngrade = makeRelease({
    baseName: 'fw-b-downgrade',
    slot: 'B',
    version: { major: 9, minor: 9, patch: 10 },
    flags: protocol.MANIFEST_FLAG_ALLOW_DOWNGRADE,
    image: makeImage(256, 31),
    keyPair
  });
  response = await uploadFiles(releaseAllowDowngrade.files, adminToken);
  record('allow-downgrade release upload succeeds',
    response.statusCode === 201 && response.body.data.allow_downgrade === true);
  const releaseAllowDowngradeId = response.body.data && response.body.data.id;
  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: protocol.packVersion(9, 9, 11) })
  );
  const downgradeAllowedPublishes = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('older release is served when its manifest allows downgrade',
    downgradeAllowedPublishes.length === 1
      && downgradeAllowedPublishes[0].payload.equals(releaseAllowDowngrade.manifest));
  if (releaseAllowDowngradeId) {
    response = await request(
      PORT,
      'DELETE',
      `/admin/dashboard/ota/releases/${releaseAllowDowngradeId}`,
      null,
      adminToken
    );
    record('allow-downgrade release delete succeeds', response.statusCode === 200);
  }
  await otaService.resetOtaState();

  // ── 9b. AdminJS OTA page handler ─────────────────────────────────────────
  const adminSession = { _id: String(admin._id), email: admin.email, role: 'admin' };
  const emailOnlyAdminSession = { email: admin.email, role: 'admin' };

  let pageResult = await callOtaPage({ method: 'GET' }, undefined);
  record('AdminJS OTA page handler rejects requests without an admin session',
    pageResult.statusCode === 401
      && pageResult.body.code === 'UNAUTHORIZED'
      && pageResult.returned === undefined);

  pageResult = await callOtaPage(
    { method: 'GET' },
    { _id: String(customer._id), email: customer.email, role: 'admin' }
  );
  record('AdminJS OTA page handler re-checks the database role and rejects non-admins',
    pageResult.statusCode === 403 && pageResult.body.code === 'FORBIDDEN');

  pageResult = await callOtaPage(
    { method: 'GET' },
    {
      _id: String(new mongoose.Types.ObjectId()),
      email: admin.email,
      role: 'admin'
    }
  );
  record('AdminJS OTA page handler rejects an unknown session id without email fallback',
    pageResult.statusCode === 403 && pageResult.body.code === 'FORBIDDEN');

  pageResult = await callOtaPage({ method: 'GET', query: { slot: 'B' } }, emailOnlyAdminSession);
  record('AdminJS OTA page lists releases and status for an admin session without _id',
    pageResult.statusCode === 200
      && pageResult.body.success === true
      && pageResult.returned === undefined
      && pageResult.body.data.releases.length === 1
      && pageResult.body.data.releases[0].id === releaseBId
      && pageResult.body.data.releases[0].slot === 'B'
      && pageResult.body.data.status
      && typeof pageResult.body.data.status.generatedAt === 'string');

  const pageRelease = makeRelease({
    baseName: 'fw-page',
    slot: 'A',
    version: { major: 2, minor: 0, patch: 10 },
    image: makeImage(300, 41),
    keyPair
  });
  const pageTemp = writeUploadTempFiles(pageRelease.files);
  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'upload' },
    files: pageTemp.rawFiles
  }, adminSession);
  fs.rmSync(pageTemp.dir, { recursive: true, force: true });
  const pageReleaseId = pageResult.body && pageResult.body.data && pageResult.body.data.id;
  const storedPageRelease = pageReleaseId
    ? await OtaRelease.findById(pageReleaseId).lean()
    : null;
  record('AdminJS OTA page upload reads Formidable temp files, attributes uploaded_by and cleans up',
    pageResult.statusCode === 201
      && pageResult.body.success === true
      && pageResult.body.data.version === '2.0.10'
      && pageResult.body.data.slot === 'A'
      && Boolean(storedPageRelease)
      && String(storedPageRelease.uploaded_by) === String(admin._id)
      && Object.values(pageTemp.paths).every((filePath) => !fs.existsSync(filePath)),
    `status=${pageResult.statusCode} body=${JSON.stringify(pageResult.body).slice(0, 180)}`);

  const invalidPageRelease = makeRelease({
    baseName: 'fw-page-invalid',
    slot: 'A',
    version: { major: 2, minor: 0, patch: 11 },
    image: makeImage(128, 42),
    keyPair
  });
  const invalidPageTemp = writeUploadTempFiles(
    invalidPageRelease.files,
    (file) => (file.field === 'json' ? Buffer.from('{bad') : file.buffer)
  );
  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'upload' },
    files: invalidPageTemp.rawFiles
  }, adminSession);
  fs.rmSync(invalidPageTemp.dir, { recursive: true, force: true });
  record('AdminJS OTA page maps validation errors and still cleans up temp files',
    pageResult.statusCode === 400
      && pageResult.body.code === 'OTA_METADATA_INVALID'
      && Object.values(invalidPageTemp.paths).every((filePath) => !fs.existsSync(filePath)));

  process.env.OTA_TRIGGER_REQUEST_WINDOW_MS = '40';
  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'trigger', roomIds: `${roomD._id}, ${roomC._id}` }
  }, adminSession);
  const pageTriggerResults = pageResult.body && pageResult.body.data && pageResult.body.data.results;
  record('AdminJS OTA page trigger parses roomIds and uses the admin user id',
    pageResult.statusCode === 200
      && Array.isArray(pageTriggerResults)
      && pageTriggerResults.length === 2
      && pageTriggerResults.every((entry) => entry.status === 'triggered' && entry.published === true),
    `status=${pageResult.statusCode} body=${JSON.stringify(pageResult.body).slice(0, 240)}`);

  await sleep(70);
  pageResult = await callOtaPage({
    method: 'GET',
    query: { action: 'status', roomId: String(roomD._id) }
  }, adminSession);
  record('AdminJS OTA page status filters by roomId and records requestedBy',
    pageResult.statusCode === 200
      && pageResult.body.data.roomId === String(roomD._id)
      && pageResult.body.data.pendingTriggers.length === 1
      && pageResult.body.data.pendingTriggers[0].roomId === String(roomD._id)
      && pageResult.body.data.pendingTriggers[0].requestedBy === String(admin._id));
  delete process.env.OTA_TRIGGER_REQUEST_WINDOW_MS;
  await otaService.resetOtaState();

  pageResult = await callOtaPage({ method: 'POST', fields: { action: 'list' } }, adminSession);
  record('AdminJS OTA page rejects the wrong method for list',
    pageResult.statusCode === 405 && pageResult.body.code === 'OTA_PAGE_METHOD_NOT_ALLOWED');

  pageResult = await callOtaPage({ method: 'GET', query: { action: 'bogus' } }, adminSession);
  record('AdminJS OTA page rejects unknown actions',
    pageResult.statusCode === 400 && pageResult.body.code === 'OTA_PAGE_ACTION_INVALID');

  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'delete', id: 'not-an-id' }
  }, adminSession);
  record('AdminJS OTA page maps invalid delete ids to the service error',
    pageResult.statusCode === 400 && pageResult.body.code === 'OTA_RELEASE_ID_INVALID');

  if (pageReleaseId) {
    pageResult = await callOtaPage({
      method: 'POST',
      fields: { action: 'delete', id: pageReleaseId }
    }, adminSession);
    const deletedPageRelease = await OtaRelease.findById(pageReleaseId).lean();
    record('AdminJS OTA page delete removes the release',
      pageResult.statusCode === 200
        && pageResult.body.success === true
        && pageResult.body.message === 'OTA release deleted'
        && deletedPageRelease === null);
  }

  // ── 10. Publish options and board ACLs ───────────────────────────────────
  const otaPublishes = published.filter((entry) => /\/ota\/(check|res\/manifest|res\/chunk)$/.test(entry.topic));
  record('all OTA publishes use QoS 1 and retain=false',
    otaPublishes.every((entry) => entry.options.qos === 1 && entry.options.retain === false));

  const acls = buildBoardAcls(String(roomA._id), roomA.esp_id);
  const publishTopics = new Set(acls.filter((acl) => acl.acltype === 'publishClientSend').map((acl) => acl.topic));
  const receiveSubTopics = new Set(acls
    .filter((acl) => acl.acltype === 'subscribePattern' && acl.allow)
    .map((acl) => acl.topic));
  const ownA = `home-automation/esp/${roomA.esp_id}`;
  record('board ACL allows publishing its own legacy topics and OTA request/diag only',
    publishTopics.has(`${ownA}/auth`)
      && publishTopics.has(`${ownA}/compact-state`)
      && publishTopics.has(`${ownA}/disconnect`)
      && publishTopics.has(`${ownA}/status`)
      && publishTopics.has(`${ownA}/ota/req`)
      && publishTopics.has(`${ownA}/diag`)
      && !publishTopics.has(`${ownA}/ota/check`)
      && !publishTopics.has(`${ownA}/ota/res/manifest`)
      && !publishTopics.has(`${ownA}/ota/res/chunk`)
      && !publishTopics.has(`${ownA}/#`));
  record('board ACL allows subscribing only to its own OTA answers and legacy topics',
    receiveSubTopics.has(`${ownA}/auth/response`)
      && receiveSubTopics.has(`${ownA}/compact-state/response`)
      && receiveSubTopics.has(`${ownA}/ota/check`)
      && receiveSubTopics.has(`${ownA}/ota/res/manifest`)
      && receiveSubTopics.has(`${ownA}/ota/res/chunk`)
      && receiveSubTopics.has(`home-automation/esp/room/${roomA._id}/#`)
      && !receiveSubTopics.has(`${ownA}/ota/req`)
      && !receiveSubTopics.has(`${ownA}/diag`)
      && !receiveSubTopics.has(`${ownA}/#`));

  const customAcls = buildBoardAcls(String(roomB._id), roomB.esp_id);
  const customTopics = new Set(customAcls.map((acl) => acl.topic));
  record('custom board ACL uses only the effective board id',
    customTopics.has(`home-automation/esp/${roomB.esp_id}/ota/req`)
      && !customTopics.has(`home-automation/esp/esp_${roomB._id}/ota/req`));

  // ── 11. Exact image-size limits (520,192 accepted / 520,196 rejected) ────
  await otaService.resetOtaState();
  const maxImage = makeImage(protocol.MAX_IMAGE_SIZE, 60);
  const maxRelease = makeRelease({
    baseName: 'fw-max',
    slot: 'A',
    version: { major: 2, minor: 0, patch: 60 },
    image: maxImage,
    keyPair
  });
  response = await uploadFiles(maxRelease.files, adminToken);
  const maxReleaseId = response.body.data && response.body.data.id;
  record('upload of exactly 520,192 bytes is accepted',
    response.statusCode === 201 && response.body.data.size === 520192,
    `status=${response.statusCode}`);
  if (maxReleaseId) {
    clearPublished();
    await inject(
      boardTopic(roomA.esp_id, 'ota/req'),
      makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
    );
    const maxManifest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
    const finalOffset = 520192 - 1024;
    clearPublished();
    await inject(
      boardTopic(roomA.esp_id, 'ota/req'),
      makeChunkFrame({ slot: 0, hwRev: 1, offset: finalOffset, maxLen: 1024 })
    );
    const finalChunkPublishes = publishedFor(boardTopic(roomA.esp_id, 'ota/res/chunk'));
    const finalChunk = finalChunkPublishes[0]
      ? protocol.parseChunkPayload(finalChunkPublishes[0].payload)
      : { valid: false };
    record('520,192-byte image full final 1,024-byte chunk is served',
      maxManifest.length === 1
        && maxManifest[0].payload.equals(maxRelease.manifest)
        && finalChunkPublishes.length === 1
        && finalChunkPublishes[0].payload.length === 1028
        && finalChunk.valid
        && finalChunk.offset === finalOffset
        && finalChunk.data.length === 1024
        && finalChunk.data.equals(maxImage.subarray(finalOffset)));
    response = await request(PORT, 'DELETE', `/admin/dashboard/ota/releases/${maxReleaseId}`, null, adminToken);
    record('max-size release delete succeeds', response.statusCode === 200);
  }

  // ── 12. Retention, rollback target, replacement manifest, key id ─────────
  await otaService.resetOtaState();
  const retained = [];
  for (let patch = 1; patch <= 4; patch += 1) {
    const release = makeRelease({
      baseName: `fw-ret-${patch}`,
      slot: 'A',
      version: { major: 5, minor: 0, patch },
      image: makeImage(512 + patch * 4, 70 + patch),
      keyPair
    });
    response = await uploadFiles(release.files, adminToken);
    const stored = response.body.data && response.body.data.id
      ? await OtaRelease.findById(response.body.data.id).lean()
      : null;
    retained.push({
      release,
      id: response.body.data && response.body.data.id,
      data: response.body.data,
      storageKey: stored ? stored.storage_key : null
    });
  }
  const [ret1, ret2, ret3, ret4] = retained;
  const ret1StillExists = ret1.id ? await OtaRelease.findById(ret1.id).lean() : null;
  const slotAReleases = await OtaRelease.find({ hw_rev: 1, slot: 0 }).lean();
  record('retention keeps only the newest 3 releases per (hw_rev, slot)',
    retained.every((entry) => entry.data && entry.data.id && entry.storageKey)
      && slotAReleases.length === 3
      && !slotAReleases.some((release) => String(release._id) === ret1.id)
      && slotAReleases.some((release) => String(release._id) === ret2.id)
      && slotAReleases.some((release) => String(release._id) === ret3.id)
      && slotAReleases.some((release) => String(release._id) === ret4.id)
      && !ret1StillExists
      && !fs.existsSync(path.join(OTA_DIR, ret1.storageKey)),
    `count=${slotAReleases.length}`);

  record('release JSON exposes the effective environment key id and match state',
    ret4.data
      && ret4.data.environment_key_id === keyPair.keyIdHex
      && ret4.data.environment_key_configured === true
      && ret4.data.matches_environment_key === true
      && ret4.data.allow_downgrade === false,
    JSON.stringify(ret4.data || {}).slice(0, 200));

  response = await request(
    PORT,
    'PUT',
    `/admin/dashboard/ota/rollback-targets/${roomA._id}`,
    { releaseId: ret3.id },
    adminToken
  );
  record('rollback target requires a signed allow_downgrade manifest',
    response.statusCode === 409 && response.body.code === 'OTA_DOWNGRADE_SIGNATURE_REQUIRED');

  const replacementManifest = buildManifestBuffer({
    hwRev: 1,
    flags: protocol.MANIFEST_FLAG_ALLOW_DOWNGRADE,
    versionPacked: ret3.release.versionPacked,
    image: ret3.release.image,
    keyId: keyPair.keyId,
    privateKey: keyPair.privateKey
  });
  const badReplacement = buildManifestBuffer({
    hwRev: 1,
    flags: 0,
    versionPacked: ret3.release.versionPacked,
    image: ret3.release.image,
    keyId: keyPair.keyId,
    privateKey: keyPair.privateKey
  });
  const badReplacementUpload = buildMultipart([
    { field: 'manifest', originalname: 'fw-ret-3.manifest', buffer: badReplacement }
  ]);
  response = await rawRequest(
    'POST',
    `/admin/dashboard/ota/releases/${ret3.id}/manifest`,
    badReplacementUpload.buffer,
    adminToken,
    badReplacementUpload.headers
  );
  record('replacement manifest without signed allow_downgrade is rejected',
    response.statusCode === 400 && response.body.code === 'OTA_DOWNGRADE_FLAG_REQUIRED');

  const pageReplacementTemp = writeUploadTempFiles([
    { field: 'manifest', originalname: 'fw-ret-3.manifest', buffer: replacementManifest }
  ]);
  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'replace-manifest', id: ret3.id },
    files: pageReplacementTemp.rawFiles
  }, adminSession);
  fs.rmSync(pageReplacementTemp.dir, { recursive: true, force: true });
  record('AdminJS OTA page replaces a manifest with a signed allow_downgrade one',
    pageResult.statusCode === 200
      && pageResult.body.data.allow_downgrade === true
      && Boolean(pageResult.body.data.manifest_replaced_at)
      && pageResult.body.data.environment_key_id === keyPair.keyIdHex
      && pageResult.body.data.matches_environment_key === true,
    `status=${pageResult.statusCode} body=${JSON.stringify(pageResult.body).slice(0, 200)}`);

  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'set-rollback-target', roomId: String(roomA._id), releaseId: ret3.id }
  }, adminSession);
  record('AdminJS OTA page pins a retained rollback target',
    pageResult.statusCode === 200
      && pageResult.body.data.release.id === ret3.id
      && pageResult.body.data.release.allow_downgrade === true);

  clearPublished();
  await otaService.resetOtaState();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: protocol.packVersion(9, 9, 9) })
  );
  const pinnedManifest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('pinned rollback target is served per room with the replacement signed manifest',
    pinnedManifest.length === 1
      && pinnedManifest[0].payload.equals(replacementManifest)
      && protocol.parseManifest(pinnedManifest[0].payload).allowDowngrade === true);

  pageResult = await callOtaPage({
    method: 'POST',
    fields: { action: 'clear-rollback-target', roomId: String(roomA._id) }
  }, adminSession);
  record('AdminJS OTA page clears the rollback target',
    pageResult.statusCode === 200 && pageResult.body.data.cleared === true);

  clearPublished();
  await inject(
    boardTopic(roomA.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 0, hwRev: 1, versionPacked: 0x02000002 })
  );
  const latestManifest = publishedFor(boardTopic(roomA.esp_id, 'ota/res/manifest'));
  record('clearing the rollback target restores the newest release selection',
    latestManifest.length === 1 && latestManifest[0].payload.equals(ret4.release.manifest));

  const otherKeyPair = makeKeyPair();
  process.env.OTA_MANIFEST_PUBLIC_KEY = otherKeyPair.pem;
  response = await request(PORT, 'GET', `/admin/dashboard/ota/releases/${ret4.id}`, null, adminToken);
  record('release detail shows environment key id beside the release key id',
    response.statusCode === 200
      && response.body.data.environment_key_id === otherKeyPair.keyIdHex
      && response.body.data.key_id === keyPair.keyIdHex
      && response.body.data.matches_environment_key === false);
  process.env.OTA_MANIFEST_PUBLIC_KEY = keyPair.pem;

  // ── 13. Board refusal versus dead session ────────────────────────────────
  process.env.OTA_TRIGGER_REQUEST_WINDOW_MS = '40';
  process.env.OTA_TRIGGER_COOLDOWN_MS = '10';
  await otaService.resetOtaState();
  roomEspConnections.clear();
  clearPublished();
  response = await request(PORT, 'POST', '/admin/dashboard/ota/trigger', {
    roomId: roomD._id.toString()
  }, adminToken);
  const refusalTrigger = response.body.data.results[0];
  const checkTopicD2 = boardTopic(roomD.esp_id, 'ota/check');
  await otaService.recordBoardAuthentication({ roomId: String(roomD._id), boardId: roomD.esp_id });
  clearPublished();
  await inject(
    boardTopic(roomD.esp_id, 'ota/req'),
    makeManifestFrame({ slot: 1, hwRev: 1, versionPacked: 0x02000002 })
  );
  const refusalManifest = publishedFor(boardTopic(roomD.esp_id, 'ota/res/manifest'));
  await inject(boardTopic(roomD.esp_id, 'diag'), JSON.stringify({
    fw: '1.0.0', slot: 'A', hw: 1, ota: 'idle'
  }));
  statusResponse = await request(
    PORT, 'GET', `/admin/dashboard/ota/status?roomId=${roomD._id}`, null, adminToken
  );
  const refusalObservation = statusResponse.body.data.observations[0] || {};
  record('board that requested manifest but no chunks is classified as a refusal, not replayed',
    refusalTrigger.status === 'triggered'
      && refusalManifest.length === 1
      && publishedFor(checkTopicD2).length === 0
      && refusalObservation.lastRefusal
      && refusalObservation.lastRefusal.classification === 'board_refusal_suspected'
      && refusalObservation.lastRefusal.triggerId === refusalTrigger.triggerId
      && statusResponse.body.data.recentTriggers[0].phase === 'refused');

  clearPublished();
  await inject(boardTopic(roomD.esp_id, 'diag'), JSON.stringify({
    fw: '1.0.0', slot: 'A', hw: 1, ota: 'idle'
  }));
  record('refusal is not replayed again in the same auth epoch',
    publishedFor(checkTopicD2).length === 0);

  await otaService.recordBoardAuthentication({ roomId: String(roomD._id), boardId: roomD.esp_id });
  clearPublished();
  await inject(boardTopic(roomD.esp_id, 'diag'), JSON.stringify({
    fw: '1.0.0', slot: 'A', hw: 1, ota: 'idle'
  }));
  const newAuthReplay = publishedFor(checkTopicD2);
  record('dead session/pending trigger returns exactly once on new authentication',
    newAuthReplay.length === 1 && newAuthReplay[0].options.qos === 1);
  delete process.env.OTA_TRIGGER_REQUEST_WINDOW_MS;
  delete process.env.OTA_TRIGGER_COOLDOWN_MS;

  // ── 14. Backup mismatch accessibility and visible alert ──────────────────
  await otaService.resetOtaState();
  let reconcileResult = await reconcileOtaStorage({ notify: false });
  record('consistent OTA storage reconciles cleanly',
    reconcileResult.ok === true && reconcileResult.mismatches.length === 0);

  const ret2Doc = await OtaRelease.findById(ret2.id).lean();
  const ret2ImagePath = path.join(OTA_DIR, ret2Doc.storage_key, 'image.bin');
  const ret2ImageBackup = fs.readFileSync(ret2ImagePath);
  fs.unlinkSync(ret2ImagePath);
  reconcileResult = await reconcileOtaStorage({ notify: false });
  statusResponse = await request(PORT, 'GET', '/admin/dashboard/ota/status', null, adminToken);
  const activeAlerts = statusResponse.body.data.alerts || [];
  record('missing release image is surfaced as a visible status alert',
    reconcileResult.ok === false
      && reconcileResult.mismatches.some((item) => item.kind === 'release_image_missing')
      && activeAlerts.length === 1
      && activeAlerts[0].key === 'ota-storage-mismatch'
      && activeAlerts[0].active === true
      && /mismatch/i.test(activeAlerts[0].message)
      && (await OtaAlert.countDocuments({ key: 'ota-storage-mismatch', active: true })) === 1,
    `alerts=${JSON.stringify(activeAlerts).slice(0, 200)}`);

  const orphanDir = path.join(OTA_DIR, 'orphan-release-files');
  fs.mkdirSync(orphanDir, { recursive: true });
  reconcileResult = await reconcileOtaStorage({ notify: false });
  record('orphan release files on the volume are also reported',
    reconcileResult.mismatches.some((item) => item.kind === 'orphan_release_files')
      && reconcileResult.mismatches.some((item) => item.kind === 'release_image_missing'));
  fs.rmSync(orphanDir, { recursive: true, force: true });

  fs.writeFileSync(ret2ImagePath, ret2ImageBackup);
  reconcileResult = await reconcileOtaStorage({ notify: false });
  statusResponse = await request(PORT, 'GET', '/admin/dashboard/ota/status', null, adminToken);
  record('restoring the missing release file clears the visible alert',
    reconcileResult.ok === true
      && (statusResponse.body.data.alerts || []).length === 0
      && (await OtaAlert.countDocuments({ key: 'ota-storage-mismatch', active: true })) === 0);

  // Cleanup created rooms/users/apartment.
  await Room.deleteMany({ _id: { $in: [roomA._id, roomB._id, roomC._id, roomD._id] } });
  await Apartment.deleteOne({ _id: apartment._id });
  await User.deleteMany({ _id: { $in: [admin._id, customer._id] } });
  await OtaRollbackTarget.deleteMany({});
  await OtaAlert.deleteMany({});
  await OtaRelease.deleteMany({});
}

main()
  .then(async () => {
    try { await stopServer(); } catch { /* ignore */ }
    context.client = null;
    await otaService.resetOtaState();
    try { fs.rmSync(OTA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(results.join('\n'));
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (error) => {
    console.error(error);
    console.log(results.join('\n'));
    try { await stopServer(); } catch { /* ignore */ }
    context.client = null;
    await otaService.resetOtaState();
    try { fs.rmSync(OTA_DIR, { recursive: true, force: true }); } catch { /* ignore */ }
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(1);
  });
