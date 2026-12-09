const logger = require('../../../config/logger');
const Task = require('../../../models/Task');
const Device = require('../../../models/Device');
const { deleteTaskRecord } = require('../../../services/taskService');
const mongoose = require('mongoose');
const accessService = require('../../../services/accessService');

/**
 * @desc    Delete a task
 * @route   DELETE /api/tasks/:taskId
 * @access  Private
 */
exports.deleteTask = async (req, res) => {
    try {
        // Check if user exists in request
        if (!req.user) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const { taskId } = req.params;
        const userId = req.user._id;

        // ✅ Validate taskId
        if (!mongoose.Types.ObjectId.isValid(taskId)) {
            return res.status(400).json({ error: 'Invalid task ID' });
        }

        // 🔍 Fetch the task and ensure it exists
        const task = await Task.findById(taskId);
        if (!task) {
            return res.status(404).json({ error: 'Task not found' });
        }

        // 🔍 Fetch the associated device
        const device = await Device.findById(task.device);
        if (!device) {
            return res.status(404).json({ error: 'Associated device not found' });
        }

        // A manager with device:manage can delete any task on the device. The
        // original creator can always delete their own task.
        const deviceAccess = await accessService.resolveDeviceAccess(req.user, device._id);
        const canManageDevice = deviceAccess &&
            accessService.hasPermission(deviceAccess, accessService.PERMISSIONS.DEVICE_MANAGE);
        const isTaskCreator = task.creator.equals ?
            task.creator.equals(userId) :
            String(task.creator) === String(userId);

        if (!canManageDevice && !isTaskCreator) {
            return res.status(403).json({ error: 'Unauthorized: You cannot delete this task' });
        }

        await deleteTaskRecord(taskId, { unschedule: true, pullFromDevice: true });

        res.status(200).json({ message: 'Task deleted successfully' });
    } catch (error) {
        logger.error('Error deleting task:', error);
        res.status(500).json({ error: 'Internal server error' });
    }
};