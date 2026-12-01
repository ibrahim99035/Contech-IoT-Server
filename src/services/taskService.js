const Task = require('../models/Task');
const Device = require('../models/Device');
const logger = require('../config/logger');

/**
 * Delete a task and all of its lightweight references.
 *
 * The scheduler already owns the running job, so callers that execute a task
 * can skip unscheduling. Controllers that delete a task manually should pass
 * `unschedule: true` so the queued/in-memory timer is removed first.
 *
 * @param {string|object} taskOrId Task document or task id
 * @param {{unschedule?: boolean, pullFromDevice?: boolean}} options
 * @returns {Promise<object|null>} Deleted task document, if it existed
 */
async function deleteTaskRecord(taskOrId, options = {}) {
  const { unschedule = false, pullFromDevice = true } = options;
  const taskId = taskOrId && taskOrId._id ? taskOrId._id : taskOrId;

  if (!taskId) return null;

  if (unschedule) {
    // Lazy require avoids a scheduler <-> task-service circular dependency at
    // module load time.
    const scheduler = require('../schedualr');
    await scheduler.unscheduleTask(String(taskId));
  }

  const task = await Task.findByIdAndDelete(taskId);

  if (task && pullFromDevice && task.device) {
    const deviceId = task.device._id || task.device;
    await Device.updateOne({ _id: deviceId }, { $pull: { tasks: task._id } });
  }

  logger.info('Task record deleted', { taskId: String(taskId) });
  return task;
}

module.exports = { deleteTaskRecord };
