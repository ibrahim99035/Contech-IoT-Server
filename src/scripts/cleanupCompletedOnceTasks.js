/**
 * Remove one-time tasks that already finished and are no longer live timers.
 *
 * These records are left behind by older server versions: a one-time task was
 * marked completed with nextExecution=null instead of being deleted, so the
 * app kept rendering it as a timer stuck at 00:00.
 *
 * Dry-run is the default:
 *   npm run cleanup:completed-once-tasks
 *
 * Apply the cleanup:
 *   npm run cleanup:completed-once-tasks -- --apply
 */

const mongoose = require('mongoose');
const connectDB = require('../config/db');
const Task = require('../models/Task');
const { deleteTaskRecord } = require('../services/taskService');

const APPLY = process.argv.includes('--apply');

async function run() {
  await connectDB();

  const tasks = await Task.find({
    'schedule.recurrence.type': 'once',
    status: 'completed',
    nextExecution: null
  }).select('_id name device lastExecuted');

  if (tasks.length === 0) {
    console.log('[cleanupCompletedOnceTasks] no completed one-time tasks found');
    return;
  }

  console.log(
    `[cleanupCompletedOnceTasks] found ${tasks.length} completed one-time task(s) ` +
    `(${APPLY ? 'deleting' : 'dry-run only'})`
  );

  for (const task of tasks) {
    console.log(
      `  ${task._id} | ${task.name} | device=${task.device} | ` +
      `lastExecuted=${task.lastExecuted ? task.lastExecuted.toISOString() : 'never'}`
    );
  }

  if (!APPLY) {
    console.log('[cleanupCompletedOnceTasks] dry-run complete; re-run with --apply to delete');
    return;
  }

  for (const task of tasks) {
    await deleteTaskRecord(task._id, { unschedule: true, pullFromDevice: true });
  }

  console.log(`[cleanupCompletedOnceTasks] deleted ${tasks.length} task(s)`);
}

run()
  .then(async () => {
    await mongoose.disconnect();
    process.exit(0);
  })
  .catch(async (error) => {
    console.error('[cleanupCompletedOnceTasks] failed:', error.message);
    await mongoose.disconnect();
    process.exit(1);
  });
