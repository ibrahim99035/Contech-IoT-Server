/**
 * Regression test for timer cleanup and app-facing ESP status.
 *
 * Verifies:
 *   - a successful one-time task is deleted and announced once on /ws/user
 *   - a recurring task survives and is rescheduled
 *   - a terminal one-time task is hidden from the live timer list
 *   - ESP status is pushed to both /ws/user and /ws/room-user
 *
 * Usage: node test/run-timer-status.js
 * Requires the test Mongo (127.0.0.1:27019) and Mosquitto (127.0.0.1:1895).
 */

'use strict';

const PORT = 5099;
const MONGO = process.env.MONGODB_URI || 'mongodb://127.0.0.1:27019/contech_timer_status_test';
const BROKER = process.env.MQTT_BROKER_URL || 'mqtt://127.0.0.1:1895';
const JWT_SECRET = 'timer_status_test_secret';

process.env.MONGODB_URI = MONGO;
process.env.MQTT_BROKER_URL = BROKER;
process.env.MQTT_ENABLED = 'true';
process.env.JWT_SECRET = JWT_SECRET;
process.env.NODE_ENV = 'test';
process.env.SCHEDULER_ENABLED = 'false';
delete process.env.MQTT_USERNAME;
delete process.env.MQTT_PASSWORD;

const jwt = require('jsonwebtoken');
const { io: ioc } = require('socket.io-client');
const { startServer, stopServer } = require('./lib/bootstrap');
const { request } = require('./lib/httpClient');
const User = require('../src/models/User');
const Apartment = require('../src/models/Apartment');
const Room = require('../src/models/Room');
const Device = require('../src/models/Device');
const Task = require('../src/models/Task');
const seedSubscriptionLimits = require('../src/scripts/seedSubscriptionLimits');
const scheduler = require('../src/services/schedulerService');
const mqttBroker = require('../src/mqtt/mqtt-broker');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let passed = 0;
let failed = 0;
const results = [];

function record(name, ok, detail = '') {
  if (ok) passed += 1;
  else failed += 1;
  results.push(`${ok ? '✅' : '❌'} [${name}] ${detail}`);
}

function connect(ns, token) {
  const sock = ioc(`http://127.0.0.1:${PORT}${ns}`, {
    auth: { token },
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
    autoConnect: false,
    timeout: 6000
  });
  const events = { task: [], esp: [], error: null };
  sock.on('task-update', (payload) => events.task.push(payload));
  sock.on('room-esp-status-updated', (payload) => events.esp.push(payload));
  sock.on('connect_error', (error) => { events.error = error.message; });
  sock.connect();

  return new Promise((resolve) => {
    let settled = false;
    sock.on('connect', () => {
      if (!settled) {
        settled = true;
        resolve({ sock, events, ok: true });
      }
    });
    setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve({ sock, events, ok: false, error: events.error || 'timeout' });
      }
    }, 6000);
  });
}

async function main() {
  await startServer({ httpPort: PORT, mongoUri: MONGO });
  await seedSubscriptionLimits();
  await Promise.all([
    User.deleteMany({}),
    Apartment.deleteMany({}),
    Room.deleteMany({}),
    Device.deleteMany({}),
    Task.deleteMany({})
  ]);

  const user = await User.create({
    name: 'Timer Status User',
    email: 'timer-status@test.com',
    password: 'TestPass123!',
    role: 'customer',
    active: true
  });
  const token = jwt.sign({ id: user._id.toString(), role: 'customer' }, JWT_SECRET, { expiresIn: '1h' });
  const apartment = await Apartment.create({ name: 'Timer Status Apt', creator: user._id, members: [user._id] });
  const room = await Room.create({
    name: 'Timer Status Room',
    apartment: apartment._id,
    creator: user._id,
    users: [user._id],
    roomPassword: 'RoomPass123!',
    esp_component_connected: false
  });
  const device = await Device.create({
    name: 'Timer Status Device',
    type: 'Light',
    room: room._id,
    creator: user._id,
    users: [user._id],
    order: 1,
    componentNumber: 'timer-status-component',
    status: 'off'
  });

  const startDate = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
  const baseTask = {
    device: device._id.toString(),
    timezone: 'UTC',
    action: { type: 'status_change', value: 'on' },
    schedule: { startDate, startTime: '12:00', recurrence: { type: 'once' } },
    notifications: { enabled: false, recipients: [], onFailure: false }
  };

  const oneTimeRes = await request(PORT, 'POST', '/api/task-handler/tasks/create-task', {
    ...baseTask,
    name: 'One Time Regression'
  }, token);
  const oneTimeId = oneTimeRes.body?.data?.task?._id;

  const recurringRes = await request(PORT, 'POST', '/api/task-handler/tasks/create-task', {
    ...baseTask,
    name: 'Daily Regression',
    schedule: { startDate, startTime: '12:00', recurrence: { type: 'daily', interval: 1 } }
  }, token);
  const recurringId = recurringRes.body?.data?.task?._id;

  const skippedRes = await request(PORT, 'POST', '/api/task-handler/tasks/create-task', {
    ...baseTask,
    name: 'Skipped Regression',
    // The successful one-time task above turns the device on, so this condition
    // is guaranteed not to match and exercises the terminal skipped path.
    conditions: [{ type: 'device_status', device: device._id.toString(), operator: 'equals', value: 'off' }]
  }, token);
  const skippedId = skippedRes.body?.data?.task?._id;

  const recurringFailureRes = await request(PORT, 'POST', '/api/task-handler/tasks/create-task', {
    ...baseTask,
    name: 'Recurring Failure Regression',
    schedule: { startDate, startTime: '12:00', recurrence: { type: 'daily', interval: 1 } },
    conditions: [{ type: 'device_status', device: device._id.toString(), operator: 'equals', value: 'off' }]
  }, token);
  const recurringFailureId = recurringFailureRes.body?.data?.task?._id;

  record('timer test setup: tasks created',
    oneTimeRes.statusCode === 201 &&
    recurringRes.statusCode === 201 &&
    skippedRes.statusCode === 201 &&
    recurringFailureRes.statusCode === 201,
    `statuses=${oneTimeRes.statusCode},${recurringRes.statusCode},${skippedRes.statusCode},${recurringFailureRes.statusCode}`);

  const userConn = await connect('/ws/user', token);
  const roomConn = await connect('/ws/room-user', token);
  await sleep(800);

  record('user socket connected', userConn.ok, userConn.error || 'connected');
  record('room-user socket connected', roomConn.ok, roomConn.error || 'connected');
  record('initial ESP status sent to /ws/user', userConn.events.esp.length > 0,
    `count=${userConn.events.esp.length}`);
  record('initial ESP status sent to /ws/room-user', roomConn.events.esp.length > 0,
    `count=${roomConn.events.esp.length}`);

  userConn.events.task.length = 0;
  userConn.events.esp.length = 0;
  roomConn.events.esp.length = 0;

  await scheduler.executeTask(oneTimeId);
  await sleep(1000);

  const oneTimeAfter = await Task.findById(oneTimeId).lean();
  const oneTimeUpdates = userConn.events.task.filter((event) => String(event.taskId) === String(oneTimeId));
  const liveAfterOneTime = await request(PORT, 'GET', '/api/task-handler/tasks/user/my-tasks', null, token);
  const liveOneTimeList = liveAfterOneTime.body?.data || liveAfterOneTime.body?.tasks || [];

  record('one-time task deleted after execution', oneTimeAfter === null, oneTimeAfter ? `status=${oneTimeAfter.status}` : 'deleted');
  record('one-time task hidden from live timer list', !liveOneTimeList.some((task) => String(task._id) === String(oneTimeId)),
    `count=${liveOneTimeList.length}`);
  record('one-time task delivered exactly one /ws/user event', oneTimeUpdates.length === 1,
    `count=${oneTimeUpdates.length}`);
  record('one-time task event marks deleted', oneTimeUpdates[0]?.deleted === true,
    JSON.stringify(oneTimeUpdates[0] || null));

  await scheduler.executeTask(recurringId);
  await sleep(1000);

  const recurringAfter = await Task.findById(recurringId).lean();
  const recurringUpdates = userConn.events.task.filter((event) => String(event.taskId) === String(recurringId));
  const liveAfterRecurring = await request(PORT, 'GET', '/api/task-handler/tasks/user/my-tasks', null, token);
  const liveRecurringList = liveAfterRecurring.body?.data || liveAfterRecurring.body?.tasks || [];

  record('recurring task survives execution', Boolean(recurringAfter), recurringAfter ? `status=${recurringAfter.status}` : 'missing');
  record('recurring task is active and rescheduled',
    recurringAfter?.status === 'active' && Boolean(recurringAfter?.nextExecution) && new Date(recurringAfter.nextExecution) > new Date(),
    recurringAfter ? `next=${recurringAfter.nextExecution}` : 'missing');
  record('recurring task remains in live timer list',
    liveRecurringList.some((task) => String(task._id) === String(recurringId)),
    `count=${liveRecurringList.length}`);
  record('recurring task delivered exactly one /ws/user event', recurringUpdates.length === 1,
    `count=${recurringUpdates.length}`);
  record('recurring task event is not marked deleted', recurringUpdates[0]?.deleted === false,
    JSON.stringify(recurringUpdates[0] || null));

  await scheduler.executeTask(skippedId);
  await sleep(1000);

  const skippedAfter = await Task.findById(skippedId).lean();
  const skippedUpdates = userConn.events.task.filter((event) => String(event.taskId) === String(skippedId));
  const liveAfterSkipped = await request(PORT, 'GET', '/api/task-handler/tasks/user/my-tasks', null, token);
  const liveSkippedList = liveAfterSkipped.body?.data || liveAfterSkipped.body?.tasks || [];
  const historyAfterSkipped = await request(PORT, 'GET', '/api/task-handler/tasks/user/my-tasks?includeTerminal=true', null, token);
  const historySkippedList = historyAfterSkipped.body?.data || historyAfterSkipped.body?.tasks || [];

  record('skipped one-time task becomes terminal', skippedAfter?.status === 'failed' && skippedAfter?.nextExecution === null,
    skippedAfter ? `status=${skippedAfter.status}, next=${skippedAfter.nextExecution}` : 'missing');
  record('skipped one-time task hidden from live timer list',
    !liveSkippedList.some((task) => String(task._id) === String(skippedId)),
    `count=${liveSkippedList.length}`);
  record('terminal history available with includeTerminal',
    historySkippedList.some((task) => String(task._id) === String(skippedId)),
    `count=${historySkippedList.length}`);
  record('skipped task delivered exactly one /ws/user event', skippedUpdates.length === 1,
    `count=${skippedUpdates.length}`);
  record('skipped one-time task event marks terminal=true', skippedUpdates[0]?.terminal === true,
    JSON.stringify(skippedUpdates[0] || null));

  await scheduler.executeTask(recurringFailureId);
  await sleep(1000);

  const recurringFailureAfter = await Task.findById(recurringFailureId).lean();
  const recurringFailureUpdates = userConn.events.task.filter((event) => String(event.taskId) === String(recurringFailureId));
  const liveAfterRecurringFailure = await request(PORT, 'GET', '/api/task-handler/tasks/user/my-tasks', null, token);
  const liveRecurringFailureList = liveAfterRecurringFailure.body?.data || liveAfterRecurringFailure.body?.tasks || [];

  record('recurring failed task remains active and rescheduled',
    recurringFailureAfter?.status === 'active' &&
    Boolean(recurringFailureAfter?.nextExecution) &&
    new Date(recurringFailureAfter.nextExecution) > new Date(),
    recurringFailureAfter ? `status=${recurringFailureAfter.status}, next=${recurringFailureAfter.nextExecution}` : 'missing');
  record('recurring failed task remains in live timer list',
    liveRecurringFailureList.some((task) => String(task._id) === String(recurringFailureId)),
    `count=${liveRecurringFailureList.length}`);
  record('recurring failed task delivered exactly one /ws/user event',
    recurringFailureUpdates.length === 1,
    `count=${recurringFailureUpdates.length}`);
  record('recurring failed task event marks terminal=false',
    recurringFailureUpdates[0]?.terminal === false,
    JSON.stringify(recurringFailureUpdates[0] || null));

  userConn.events.esp.length = 0;
  roomConn.events.esp.length = 0;

  await mqttBroker.updateRoomEspStatus(room._id.toString(), true);
  await sleep(700);
  const onlineUser = userConn.events.esp.filter((event) => event.espConnected === true);
  const onlineRoom = roomConn.events.esp.filter((event) => event.espConnected === true);

  userConn.events.esp.length = 0;
  roomConn.events.esp.length = 0;

  await mqttBroker.updateRoomEspStatus(room._id.toString(), false);
  await sleep(700);
  const offlineUser = userConn.events.esp.filter((event) => event.espConnected === false);
  const offlineRoom = roomConn.events.esp.filter((event) => event.espConnected === false);

  record('ESP online pushed to /ws/user', onlineUser.length === 1, `count=${onlineUser.length}`);
  record('ESP online pushed to /ws/room-user', onlineRoom.length === 1, `count=${onlineRoom.length}`);
  record('ESP offline pushed to /ws/user', offlineUser.length === 1, `count=${offlineUser.length}`);
  record('ESP offline pushed to /ws/room-user', offlineRoom.length === 1, `count=${offlineRoom.length}`);

  userConn.sock.close();
  roomConn.sock.close();
  await Promise.all([
    Task.deleteMany({}),
    Device.deleteMany({}),
    Room.deleteMany({}),
    Apartment.deleteMany({}),
    User.deleteMany({})
  ]);
}

main()
  .then(async () => {
    await stopServer();
    console.log(results.join('\n'));
    console.log(`\nTotal: ${passed + failed} | Passed: ${passed} | Failed: ${failed}`);
    process.exit(failed === 0 ? 0 : 1);
  })
  .catch(async (error) => {
    console.error(error);
    try { await stopServer(); } catch (_) { /* ignore */ }
    process.exit(2);
  });
