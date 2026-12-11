/**
 * Public site metrics coverage.
 *
 * Verifies the unauthenticated endpoint is flag-gated, returns only the four
 * aggregate counts, never leaks tenant data, and caches its payload.
 *
 * Run: node test/run-public-metrics.js
 */
'use strict';

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const Device = require('../src/models/Device');
const Organization = require('../src/models/Organization');
const siteMetricsService = require('../src/services/siteMetricsService');

const PORT = 5099;
const PASSWORD = 'TestPass123!';

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

function assert(name, condition, detail = '') {
  record(name, Boolean(condition), detail);
}

async function main() {
  process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_public_metrics_test';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret';
  process.env.PORT = String(PORT);
  process.env.NODE_ENV = 'test';
  process.env.MQTT_BROKER_URL = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1885';
  process.env.MQTT_ENABLED = 'false';
  process.env.SCHEDULER_ENABLED = 'false';
  process.env.PUBLIC_SITE_METRICS_ENABLED = 'false';

  try {
    await startServer({ httpPort: PORT, mongoUri: process.env.MONGODB_URI });

    await Promise.all([
      User.deleteMany({}),
      Apartment.deleteMany({}),
      Room.deleteMany({}),
      Device.deleteMany({}),
      Organization.deleteMany({})
    ]);
    await siteMetricsService.clearCache();

    const owner = await User.create({
      name: 'Metrics Owner',
      email: 'metrics-owner@public-fixture.com',
      password: PASSWORD,
      role: 'customer',
      active: true,
      emailActivated: true
    });

    const activeOrg = await Organization.create({
      name: 'Active Portfolio',
      owner: owner._id,
      status: 'active'
    });
    await Organization.create({
      name: 'Archived Portfolio',
      owner: owner._id,
      status: 'archived'
    });

    const apartment = await Apartment.create({
      name: 'Unit 1A',
      creator: owner._id,
      organization: activeOrg._id
    });
    const room = await Room.create({
      name: 'Living Room',
      type: 'living_room',
      creator: owner._id,
      apartment: apartment._id
    });
    await Device.create({
      name: 'Main Light',
      type: 'Light',
      room: room._id,
      creator: owner._id,
      order: 1
    });

    // Disabled flag must look like a missing route.
    const disabled = await request(PORT, 'GET', '/api/public/site-metrics');
    assert('metrics/disabled flag returns 404', disabled.statusCode === 404,
      `-> ${disabled.statusCode}`);
    assert('metrics/disabled flag returns stable code',
      disabled.body?.code === 'PUBLIC_METRICS_DISABLED', String(disabled.body?.code));

    process.env.PUBLIC_SITE_METRICS_ENABLED = 'true';
    const enabled = await request(PORT, 'GET', '/api/public/site-metrics');
    assert('metrics/enabled returns 200', enabled.statusCode === 200,
      `-> ${enabled.statusCode} ${JSON.stringify(enabled.body).slice(0, 200)}`);

    const metrics = enabled.body?.data?.metrics;
    assert('metrics/response contains four entries', Array.isArray(metrics) && metrics.length === 4,
      `count=${Array.isArray(metrics) ? metrics.length : '?'}`);

    const byKey = new Map((metrics || []).map((item) => [item.key, item.value]));
    assert('metrics/units count', byKey.get('units') === 1, `units=${byKey.get('units')}`);
    assert('metrics/rooms count', byKey.get('rooms') === 1, `rooms=${byKey.get('rooms')}`);
    assert('metrics/devices count', byKey.get('devices') === 1, `devices=${byKey.get('devices')}`);
    assert('metrics/active portfolios only', byKey.get('portfolios') === 1,
      `portfolios=${byKey.get('portfolios')}`);
    assert('metrics/has updatedAt timestamp', Boolean(enabled.body?.data?.updatedAt),
      String(enabled.body?.data?.updatedAt));

    // The public payload must not contain tenant identifiers or operational data.
    const serialized = JSON.stringify(enabled.body);
    for (const forbidden of ['metrics-owner@public-fixture.com', 'Active Portfolio', 'Unit 1A',
      'Living Room', 'Main Light', 'online', 'alert', 'users']) {
      assert(`metrics/omits ${forbidden}`, !serialized.toLowerCase().includes(forbidden.toLowerCase()));
    }

    // Cached response should not change until the cache is cleared.
    await Apartment.create({ name: 'Unit 2B', creator: owner._id, organization: activeOrg._id });
    const cached = await request(PORT, 'GET', '/api/public/site-metrics');
    const cachedUnits = new Map((cached.body?.data?.metrics || []).map((item) => [item.key, item.value]))
      .get('units');
    assert('metrics/cached response stays stable', cachedUnits === 1, `units=${cachedUnits}`);

    await siteMetricsService.clearCache();
    const refreshed = await request(PORT, 'GET', '/api/public/site-metrics');
    const refreshedUnits = new Map((refreshed.body?.data?.metrics || []).map((item) => [item.key, item.value]))
      .get('units');
    assert('metrics/refreshes after cache clear', refreshedUnits === 2, `units=${refreshedUnits}`);
  } catch (error) {
    record('test harness', false, error.stack || error.message);
  } finally {
    try {
      await stopServer();
    } catch {
      // ignore shutdown errors
    }
  }

  console.log(results.join('\n'));
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

if (require.main === module) {
  main();
}
