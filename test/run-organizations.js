/**
 * Focused integration coverage for the landlord/portfolio management layer.
 *
 * Exercises organization creation, property/unit management, resident
 * invitations, unit/room/device access isolation, organization billing,
 * destructive-action guards, and credential redaction.
 *
 * Run: node test/run-organizations.js
 */
'use strict';

const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const mongoose = require('mongoose');

const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const { installProvisioningStub } = require('./lib/provisioningStub');
const seedAll = require('../src/scripts/seedSubscriptionLimits');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const Device = require('../src/models/Device');
const Task = require('../src/models/Task');
const Organization = require('../src/models/Organization');
const OrganizationMember = require('../src/models/OrganizationMember');
const ApartmentMembership = require('../src/models/ApartmentMembership');
const Invitation = require('../src/models/Invitation');
const Property = require('../src/models/Property');
const SubscriptionLimits = require('../src/models/SubscriptionLimits');
const OrganizationAuditLog = require('../src/models/OrganizationAuditLog');
const {
  SubscriptionPlan,
  Subscription
} = require('../src/models/subscriptionSystemModels');

const PORT = 5097;
const PASSWORD = 'TestPass123!';
const sha256 = (value) => crypto.createHash('sha256').update(String(value)).digest('hex');

let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`.trim());
}

async function check(name, method, path, body, token, expected) {
  const response = await request(PORT, method, path, body, token);
  const ok = Array.isArray(expected)
    ? expected.includes(response.statusCode)
    : response.statusCode === expected;
  record(name, ok, `-> ${response.statusCode}${ok ? '' : ` (expected ${expected})`} ${
    ok ? '' : JSON.stringify(response.body).slice(0, 240)
  }`);
  return response;
}

function assert(name, condition, detail = '') {
  record(name, Boolean(condition), detail);
}

async function main() {
  process.env.MONGODB_URI = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_org_test';
  process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-only-jwt-secret';
  process.env.PORT = String(PORT);
  process.env.NODE_ENV = 'test';
  process.env.MQTT_BROKER_URL = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1885';
  process.env.ORG_MANAGEMENT_ENABLED = 'true';
  process.env.ORG_BILLING_ENABLED = 'true';
  process.env.ORG_INVITES_ENABLED = 'true';
  process.env.ORG_INVITE_RETURN_TOKEN = 'true';
  process.env.ROOM_SECRET_GENERATION_ENABLED = 'false';
  process.env.MQTT_PER_BOARD_CREDENTIALS_ENABLED = 'true';
  installProvisioningStub();

  let server;
  try {
    server = await startServer({ httpPort: PORT, mongoUri: process.env.MONGODB_URI });
    await seedAll();

    await Promise.all([
      User.deleteMany({}),
      Apartment.deleteMany({}),
      Room.deleteMany({}),
      Device.deleteMany({}),
      Task.deleteMany({}),
      Organization.deleteMany({}),
      OrganizationMember.deleteMany({}),
      ApartmentMembership.deleteMany({}),
      Invitation.deleteMany({}),
      Property.deleteMany({}),
      OrganizationAuditLog.deleteMany({}),
      Subscription.deleteMany({}),
      SubscriptionPlan.deleteMany({})
    ]);
    await seedAll();

    // Older rows can lack a limit leaf that was added later (production Gold
    // and Platinum were missing `members`). The seeder must repair only the
    // missing leaf and leave admin-edited values untouched.
    await SubscriptionLimits.updateOne({ planName: 'gold' }, { $unset: { 'limits.members': '' } });
    await seedAll();
    const repairedGold = await SubscriptionLimits.findOne({ planName: 'gold' });
    assert('seed fills missing member limits',
      repairedGold?.limits?.members?.perApartment === 6,
      JSON.stringify(repairedGold?.limits?.members || {}));

    const makeUser = async (key, role = 'customer') => {
      const user = await User.create({
        name: `Org ${key}`,
        email: `${key}@org-fixture.com`,
        password: PASSWORD,
        role,
        active: true,
        emailActivated: true
      });
      return {
        user,
        token: jwt.sign({ id: user._id.toString(), role }, process.env.JWT_SECRET, { expiresIn: '1d' })
      };
    };

    const owner = await makeUser('owner');
    const resident = await makeUser('resident');
    const outsider = await makeUser('outsider');
    const admin = await makeUser('admin', 'admin');

    // Health / management flag is on.
    await check('health', 'GET', '/health', null, null, 200);

    // Organization creation and isolation.
    const orgResponse = await check('organization/create', 'POST', '/api/organizations',
      { name: 'Riverside Portfolio', locale: 'en' }, owner.token, 201);
    const organization = orgResponse.body?.data?.organization;
    assert('organization/create returns id', Boolean(organization?._id), String(organization?._id));
    const orgId = String(organization?._id);

    await check('organization/outsider cannot read', 'GET', `/api/organizations/${orgId}`,
      null, outsider.token, 404);
    await check('organization/owner can read', 'GET', `/api/organizations/${orgId}`,
      null, owner.token, 200);

    // Upgrade organization to Gold (3 units / 6 residents / 8 rooms).
    const plansResponse = await check('subscription/plans', 'GET', '/api/subscription/plans',
      null, null, 200);
    const plans = plansResponse.body?.data?.plans || plansResponse.body?.data || [];
    const gold = plans.find(plan => String(plan.name).toLowerCase() === 'gold');
    assert('subscription/plans exposes numeric limits', Boolean(gold?.limits?.apartments), JSON.stringify(gold?.limits || {}));
    assert('subscription/plans marks Gold popular metadata', gold?.badge === 'most_popular', String(gold?.badge));
    assert('subscription/plans exposes currency', gold?.currency === 'USD', String(gold?.currency));
    assert('subscription/plans exposes Arabic description',
      typeof gold?.descriptionAr === 'string' && gold.descriptionAr.length > 0,
      String(gold?.descriptionAr));

    await check('organization/billing subscribe gold', 'POST', '/api/subscription/',
      { subscriptionPlanId: String(gold._id), organizationId: orgId, autoRenew: true }, owner.token, [200, 201]);
    const usageResponse = await check('organization/usage after upgrade', 'GET',
      `/api/organizations/${orgId}/usage`, null, owner.token, 200);
    assert('organization/usage uses gold apartment limit',
      usageResponse.body?.data?.limits?.apartments?.owned === 3,
      JSON.stringify(usageResponse.body?.data?.limits?.apartments));

    // Property and unit creation.
    const propertyResponse = await check('property/create', 'POST', `/api/organizations/${orgId}/properties`,
      { name: 'Riverside Building', address: '1 River Road' }, owner.token, 201);
    const propertyId = String(propertyResponse.body?.data?.property?._id);
    assert('property/create returns id', Boolean(propertyId), propertyId);

    const unitResponse = await check('unit/create', 'POST', `/api/organizations/${orgId}/apartments`,
      { name: 'Unit 101', unitLabel: '101', propertyId }, owner.token, 201);
    const unitId = String(unitResponse.body?.data?.unit?._id);
    assert('unit/create returns id', Boolean(unitId), unitId);

    await check('unit/outsider cannot read', 'GET', `/api/organizations/${orgId}/apartments/${unitId}`,
      null, outsider.token, 404);

    // Unit manager invitation would be a separate role path; resident invite is
    // the cross-tenant authorization path exercised here.
    const inviteResponse = await check('resident/invite', 'POST',
      `/api/organizations/${orgId}/apartments/${unitId}/residents/invite`,
      { email: resident.user.email, role: 'resident' }, owner.token, 201);
    const inviteUrl = inviteResponse.body?.data?.inviteUrl;
    assert('resident/invite returns one-time token outside production', Boolean(inviteUrl), String(inviteUrl));
    const inviteToken = inviteUrl ? inviteUrl.split('/').pop() : '';

    await check('invitation/preview', 'GET', `/api/invitations/${inviteToken}`, null, null, 200);
    await check('invitation/accept', 'POST', `/api/invitations/${inviteToken}/accept`,
      null, resident.token, 200);
    await check('invitation/replay rejected', 'POST', `/api/invitations/${inviteToken}/accept`,
      null, resident.token, 410);

    const residentApartments = await check('resident/sees invited unit', 'GET',
      '/api/apartments-handler/apartments/member', null, resident.token, 200);
    assert('resident/sees invited unit in list',
      (residentApartments.body?.data || []).some(apt => String(apt._id) === unitId));

    // Room creation and room-level isolation.
    const roomResponse = await check('room/create', 'POST', '/api/rooms-handler/rooms/create',
      { name: 'Living Room', type: 'living_room', apartment: unitId, roomPassword: 'RoomPass123!' },
      owner.token, 201);
    const roomId = String(roomResponse.body?.data?.room?._id);
    assert('room/create returns id', Boolean(roomId), roomId);

    await check('room/outsider cannot read', 'GET', `/api/rooms-handler/rooms/get-users/${roomId}`,
      null, outsider.token, 404);
    await check('room/resident unassigned cannot read', 'GET',
      `/api/rooms-handler/rooms/get-users/${roomId}`, null, resident.token, 404);

    await check('room/assign resident', 'PUT', `/api/rooms-handler/rooms/${roomId}/add-users`,
      { userIds: [String(resident.user._id)] }, owner.token, 200);
    await check('room/resident can read after assignment', 'GET',
      `/api/rooms-handler/rooms/get-users/${roomId}`, null, resident.token, 200);

    // Device creation and device-level isolation.
    const deviceResponse = await check('device/create', 'POST', '/api/device-handler/devices/create',
      {
        name: 'Living Light',
        type: 'Light',
        room: roomId,
        order: 1,
        componentNumber: 'serial-living-light'
      }, owner.token, 201);
    const deviceId = String(deviceResponse.body?.data?.device?._id);
    assert('device/create returns id', Boolean(deviceId), deviceId);

    await check('device/outsider cannot read users', 'GET',
      `/api/device-handler/devices/get-users/device/${deviceId}`, null, outsider.token, 404);

    const beforeAssign = await check('device/resident list before assignment', 'GET',
      '/api/device-handler/devices', null, resident.token, 200);
    assert('device/resident list excludes unassigned device',
      !(beforeAssign.body?.data || []).some(device => String(device._id) === deviceId));

    await check('device/assign resident', 'PUT', `/api/device-handler/devices/${deviceId}/assign-users`,
      { userIds: [String(resident.user._id)] }, owner.token, 200);
    const afterAssign = await check('device/resident list after assignment', 'GET',
      '/api/device-handler/devices', null, resident.token, 200);
    assert('device/resident list includes assigned device',
      (afterAssign.body?.data || []).some(device => String(device._id) === deviceId));

    // Destructive-action guards and role boundaries.
    await check('unit/delete blocked with active resident', 'DELETE',
      `/api/organizations/${orgId}/apartments/${unitId}`, null, owner.token, 409);
    await check('property/archive blocked with units', 'DELETE',
      `/api/organizations/${orgId}/properties/${propertyId}`, null, owner.token, 409);
    await check('room/resident cannot delete', 'DELETE',
      `/api/rooms-handler/rooms/delete/${roomId}`, null, resident.token, 403);
    await check('unit/resident cannot use org route', 'DELETE',
      `/api/organizations/${orgId}/apartments/${unitId}`, null, resident.token, 404);
    await check('owner/delete-account blocked while owning portfolio', 'DELETE',
      '/api/auth/delete-account', null, owner.token, 409);

    // No credential hashes in admin room/device responses.
    const adminRoom = await check('admin/room-by-id', 'GET',
      `/admin/dashboard/rooms/get-room-by-id/${roomId}`, null, admin.token, 200);
    const adminRoomData = adminRoom.body?.data || {};
    assert('admin/room response omits roomPassword',
      !Object.prototype.hasOwnProperty.call(adminRoomData, 'roomPassword'));
    assert('admin/room response omits roomSecretHash',
      !Object.prototype.hasOwnProperty.call(adminRoomData, 'roomSecretHash'));
    assert('admin/room response omits device componentNumber',
      !(adminRoomData.devices || []).some(device => device.componentNumber));

    const adminDevice = await check('admin/device-by-id', 'GET',
      `/admin/dashboard/devices/get-device-by-id/${deviceId}`, null, admin.token, 200);
    assert('admin/device response omits componentNumber',
      !Object.prototype.hasOwnProperty.call(adminDevice.body?.data || {}, 'componentNumber'));

    // Usage/audit read remains available to the owner.
    await check('organization/audit', 'GET', `/api/organizations/${orgId}/audit`,
      null, owner.token, 200);

    // Feature-flag gating: a disabled feature must look like a missing route (404)
    // for authenticated and anonymous callers alike.
    process.env.ORG_MANAGEMENT_ENABLED = 'false';
    await check('organization/disabled management 404 without auth', 'GET',
      '/api/organizations', null, null, 404);
    await check('organization/disabled management 404 with auth', 'GET',
      `/api/organizations/${orgId}`, null, owner.token, 404);
    process.env.ORG_MANAGEMENT_ENABLED = 'true';

    process.env.ORG_INVITES_ENABLED = 'false';
    await check('invitation/disabled invites 404 preview', 'GET',
      '/api/invitations/disabled-token', null, null, 404);
    await check('invitation/disabled invites 404 accept', 'POST',
      '/api/invitations/disabled-token/accept', {}, owner.token, 404);
    process.env.ORG_INVITES_ENABLED = 'true';

    process.env.ORG_BILLING_ENABLED = 'false';
    await check('billing/disabled 404', 'POST', '/api/subscription/',
      { subscriptionPlanId: String(gold._id), organizationId: orgId }, owner.token, 404);
    process.env.ORG_BILLING_ENABLED = 'true';

    // The seeder must fill new copy fields without overwriting admin edits.
    const goldId = new mongoose.Types.ObjectId(gold._id);
    await SubscriptionPlan.collection.updateOne(
      { _id: goldId },
      { $unset: { currency: '', descriptionAr: '' } }
    );
    const rawBefore = await SubscriptionPlan.collection.findOne({ _id: goldId });
    assert('seed setup removed currency', rawBefore.currency === undefined);
    assert('seed setup removed Arabic description', rawBefore.descriptionAr === undefined);

    await seedAll();
    const rawAfter = await SubscriptionPlan.collection.findOne({ _id: goldId });
    assert('seed fills missing currency', rawAfter.currency === 'USD', String(rawAfter.currency));
    assert('seed fills missing Arabic description',
      typeof rawAfter.descriptionAr === 'string' && rawAfter.descriptionAr.length > 0,
      String(rawAfter.descriptionAr));

    await SubscriptionPlan.collection.updateOne(
      { _id: goldId },
      { $set: { currency: 'EGP', descriptionAr: 'admin-edited Arabic copy' } }
    );
    await seedAll();
    const adminEdited = await SubscriptionPlan.collection.findOne({ _id: goldId });
    assert('seed preserves admin-edited currency', adminEdited.currency === 'EGP',
      String(adminEdited.currency));
    assert('seed preserves admin-edited Arabic description',
      adminEdited.descriptionAr === 'admin-edited Arabic copy', String(adminEdited.descriptionAr));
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
