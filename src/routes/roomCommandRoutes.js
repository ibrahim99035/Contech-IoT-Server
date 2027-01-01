/**
 * Compatibility mount for the room command endpoint at
 * POST /api/rooms/:roomId/command (the canonical rooms API is mounted at
 * /api/rooms-handler, which exposes /api/rooms-handler/rooms/:roomId/command).
 */

'use strict';

const express = require('express');
const router = express.Router();

const { sendRoomCommand } = require('../controllers/control/rooms/sendRoomCommand');
const { protect } = require('../middleware/authMiddleware');
const { requireRoomAccess } = require('../middleware/accessMiddleware');
const { PERMISSIONS } = require('../services/accessService');

router.post('/:roomId/command', protect, requireRoomAccess(PERMISSIONS.DEVICE_CONTROL), sendRoomCommand);

module.exports = router;
