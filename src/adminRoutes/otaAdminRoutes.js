const express = require('express');
const multer = require('multer');

const router = express.Router();
const { protect } = require('../middleware/authMiddleware');
const { authorizeRoles } = require('../middleware/roleMiddleware');
const otaController = require('../controllers/admin/ota.admin.controllers/otaController');

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 2 * 1024 * 1024,
    files: 3,
    fields: 10
  }
});

function uploadOtaFiles(req, res, next) {
  upload.any()(req, res, (error) => {
    if (!error) return next();
    if (error instanceof multer.MulterError) {
      const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({
        success: false,
        message: `Invalid OTA upload: ${error.message}`,
        code: error.code === 'LIMIT_FILE_SIZE' ? 'OTA_UPLOAD_TOO_LARGE' : 'OTA_UPLOAD_INVALID'
      });
    }
    return next(error);
  });
}

/**
 * @openapi
 * /admin/dashboard/ota/releases:
 *   post:
 *     summary: Admin - Upload an OTA release (<name>.bin, <name>.manifest, <name>.json)
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         multipart/form-data:
 *           schema:
 *             type: object
 *             required: [bin, manifest, json]
 *             properties:
 *               bin: { type: string, format: binary }
 *               manifest: { type: string, format: binary }
 *               json: { type: string, format: binary }
 *     responses:
 *       201: { description: OTA release uploaded and validated }
 *       400: { description: Invalid release files }
 *       409: { description: Release already exists }
 *   get:
 *     summary: Admin - List OTA releases
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: hw_rev
 *         schema: { type: integer }
 *       - in: query
 *         name: slot
 *         schema: { type: string, enum: [A, B, '0', '1'] }
 *     responses:
 *       200: { description: OTA releases }
 *
 * /admin/dashboard/ota/releases/{id}:
 *   get:
 *     summary: Admin - Get one OTA release
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OTA release }
 *       404: { description: Not found }
 *   delete:
 *     summary: Admin - Delete an OTA release
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: id
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OTA release deleted }
 *
 * /admin/dashboard/ota/trigger:
 *   post:
 *     summary: Admin - Trigger an OTA check for one room or a batch of rooms
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             properties:
 *               roomId: { type: string }
 *               roomIds:
 *                 type: array
 *                 items: { type: string }
 *     responses:
 *       200: { description: Trigger results per room }
 *
 * /admin/dashboard/ota/status:
 *   get:
 *     summary: Admin - OTA sessions, pending triggers, diag/completion observations
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: query
 *         name: roomId
 *         schema: { type: string }
 *     responses:
 *       200: { description: OTA status }
 *
 * /admin/dashboard/ota/status/{roomId}:
 *   get:
 *     summary: Admin - OTA status for one room
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     parameters:
 *       - in: path
 *         name: roomId
 *         required: true
 *         schema: { type: string }
 *     responses:
 *       200: { description: OTA status for the room }
 */


/**
 * @openapi
 * /admin/dashboard/ota/rollback-targets:
 *   get:
 *     summary: Admin - List per-room OTA rollback targets
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Rollback targets }
 *
 * /admin/dashboard/ota/rollback-targets/{roomId}:
 *   put:
 *     summary: Admin - Pin a retained release as a room rollback target
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Target pinned }
 *   delete:
 *     summary: Admin - Clear a room rollback target
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Target cleared }
 *
 * /admin/dashboard/ota/releases/{id}/manifest:
 *   post:
 *     summary: Admin - Replace a release manifest with a signed allow-downgrade replacement
 *     tags: [Admin OTA]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200: { description: Manifest replaced }
 */

router.post(
  '/releases',
  protect,
  authorizeRoles('admin'),
  uploadOtaFiles,
  otaController.uploadRelease
);
router.get('/releases', protect, authorizeRoles('admin'), otaController.listReleases);
router.get('/releases/:id', protect, authorizeRoles('admin'), otaController.getReleaseById);
router.delete('/releases/:id', protect, authorizeRoles('admin'), otaController.deleteRelease);
router.post('/releases/:id/manifest', protect, authorizeRoles('admin'), uploadOtaFiles, otaController.replaceReleaseManifest);
router.get('/rollback-targets', protect, authorizeRoles('admin'), otaController.listRollbackTargets);
router.put('/rollback-targets/:roomId', protect, authorizeRoles('admin'), otaController.setRollbackTarget);
router.delete('/rollback-targets/:roomId', protect, authorizeRoles('admin'), otaController.clearRollbackTarget);
router.post('/rollback-targets', protect, authorizeRoles('admin'), otaController.setRollbackTarget);
router.post('/rollback-targets/clear', protect, authorizeRoles('admin'), otaController.clearRollbackTarget);
router.post('/reconcile', protect, authorizeRoles('admin'), otaController.reconcileStorage);
router.post('/trigger', protect, authorizeRoles('admin'), otaController.triggerUpdate);
router.get('/status', protect, authorizeRoles('admin'), otaController.getStatus);
router.get('/status/:roomId', protect, authorizeRoles('admin'), otaController.getStatus);

module.exports = router;
