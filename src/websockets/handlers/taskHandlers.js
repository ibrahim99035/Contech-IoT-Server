const taskEvents = require('../taskEventEmitter');
const mqttBroker = require('../../mqtt/mqtt-broker');
const logger = require('../../config/logger');

function taskTargetIds(taskData) {
  return {
    taskId: String(taskData.taskId || taskData._id || ''),
    deviceId: taskData.device?._id
      ? String(taskData.device._id)
      : (taskData.device ? String(taskData.device) : null),
    creatorId: taskData.creator?._id
      ? String(taskData.creator._id)
      : (taskData.creator ? String(taskData.creator) : null)
  };
}

function publishTaskEvent(taskData, status, message) {
  const { taskId, deviceId, creatorId } = taskTargetIds(taskData);

  if (!deviceId) return;

  try {
    if (mqttBroker.client && mqttBroker.client.connected) {
      mqttBroker.client.publish(
        `home-automation/${deviceId}/task`,
        JSON.stringify({
          taskId,
          status,
          message,
          timestamp: new Date(),
          device: deviceId,
          creator: creatorId,
          action: taskData.action,
          deleted: Boolean(taskData.deleted)
        }),
        { qos: 1 }
      );
      logger.info(`Task ${status} published to MQTT for device ${deviceId}`);
    }
  } catch (mqttError) {
    logger.error(`Error publishing task ${status} to MQTT:`, mqttError);
  }
}

function registerTaskHandlers(io) {
  taskEvents.on('task-executed', async (taskData) => {
    try {
      const { taskId, deviceId, creatorId } = taskTargetIds(taskData);
      logger.info(`Task executed: ${taskData.name}`);

      // Broadcast update to the device
      if (deviceId) {
        io.of('/ws/device').to(`device:${deviceId}`).emit('task-update', {
          taskId,
          device: deviceId,
          status: 'executed',
          message: `Task "${taskData.name}" was executed.`,
          action: taskData.action,
          deleted: Boolean(taskData.deleted)
        });
      }

      // Broadcast update to the task creator
      if (creatorId) {
        io.of('/ws/user').to(`user:${creatorId}`).emit('task-update', {
          taskId,
          user: creatorId,
          status: 'executed',
          message: `Your task "${taskData.name}" has been executed.`,
          device: taskData.device,
          action: taskData.action,
          deleted: Boolean(taskData.deleted)
        });
      }

      publishTaskEvent(taskData, 'executed', `Task "${taskData.name}" was executed.`);
    } catch (error) {
      logger.error('Error broadcasting task execution:', error);
    }
  });

  taskEvents.on('task-failed', async (taskData) => {
    try {
      const { taskId, deviceId, creatorId } = taskTargetIds(taskData);
      const message = taskData.message || 'Task failed';
      logger.info(`Task failed: ${taskData.name} - ${message}`);

      // Broadcast failure to the device
      if (deviceId) {
        io.of('/ws/device').to(`device:${deviceId}`).emit('task-update', {
          taskId,
          device: deviceId,
          status: 'failed',
          message,
          deleted: Boolean(taskData.deleted),
          terminal: Boolean(taskData.terminal)
        });
      }

      // Broadcast failure to the task creator
      if (creatorId) {
        io.of('/ws/user').to(`user:${creatorId}`).emit('task-update', {
          taskId,
          user: creatorId,
          status: 'failed',
          message,
          device: taskData.device,
          deleted: Boolean(taskData.deleted),
          terminal: Boolean(taskData.terminal)
        });
      }

      publishTaskEvent(taskData, 'failed', message);
    } catch (error) {
      logger.error('Error broadcasting task failure:', error);
    }
  });
}

module.exports = { registerTaskHandlers };
