const mongoose = require('mongoose');
const accessService = require('../services/accessService');
const features = require('../config/features');

function invalidId(res) {
  return res.status(400).json({
    success: false,
    message: 'Invalid resource ID',
    code: 'INVALID_ID'
  });
}

function forbidden(res) {
  return res.status(403).json({
    success: false,
    message: 'Access forbidden: insufficient permissions',
    code: 'FORBIDDEN'
  });
}

function notFound(res, resource) {
  return res.status(404).json({
    success: false,
    message: `${resource} not found`,
    code: 'NOT_FOUND'
  });
}

function requireFeature(isEnabled, code, message) {
  return (req, res, next) => {
    if (!isEnabled()) {
      return res.status(404).json({ success: false, message, code });
    }
    return next();
  };
}

const requireOrgManagement = requireFeature(
  features.isOrgManagementEnabled,
  'ORG_MANAGEMENT_DISABLED',
  'Organization management is not enabled'
);

function requireOrgAccess(permission) {
  return async (req, res, next) => {
    try {
      const organizationId = req.params.orgId || req.params.organizationId || req.body.organizationId;
      if (!organizationId || !mongoose.Types.ObjectId.isValid(organizationId)) return invalidId(res);

      const access = await accessService.resolveOrganizationAccess(req.user, organizationId);
      if (!access) return notFound(res, 'Organization');
      if (permission && !accessService.hasPermission(access, permission)) return forbidden(res);

      req.orgAccess = access;
      req.access = access;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireApartmentAccess(permission) {
  return async (req, res, next) => {
    try {
      const apartmentId = req.params.apartmentId || req.params.id ||
        req.body.apartmentId || req.body.apartment;
      if (!apartmentId || !mongoose.Types.ObjectId.isValid(apartmentId)) return invalidId(res);

      const access = await accessService.resolveApartmentAccess(req.user, apartmentId);
      if (!access) return notFound(res, 'Apartment');
      if (permission && !accessService.hasPermission(access, permission)) return forbidden(res);

      req.apartmentAccess = access;
      req.access = access;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireRoomAccess(permission) {
  return async (req, res, next) => {
    try {
      const roomId = req.params.roomId || req.params.id || req.body.roomId;
      if (!roomId || !mongoose.Types.ObjectId.isValid(roomId)) return invalidId(res);

      const access = await accessService.resolveRoomAccess(req.user, roomId);
      if (!access) return notFound(res, 'Room');
      if (permission && !accessService.hasPermission(access, permission)) return forbidden(res);

      req.roomAccess = access;
      req.apartmentAccess = access;
      req.access = access;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireRoomBodyAccess(permission) {
  return async (req, res, next) => {
    try {
      const roomId = req.body.room || req.body.roomId;
      if (!roomId || !mongoose.Types.ObjectId.isValid(roomId)) return invalidId(res);

      const access = await accessService.resolveRoomAccess(req.user, roomId);
      if (!access) return notFound(res, 'Room');
      if (permission && !accessService.hasPermission(access, permission)) return forbidden(res);

      req.roomAccess = access;
      req.apartmentAccess = access;
      req.access = access;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireDeviceAccess(permission) {
  return async (req, res, next) => {
    try {
      const deviceId = req.params.deviceId || req.params.id || req.body.deviceId;
      if (!deviceId || !mongoose.Types.ObjectId.isValid(deviceId)) return invalidId(res);

      const access = await accessService.resolveDeviceAccess(req.user, deviceId);
      if (!access) return notFound(res, 'Device');
      if (permission && !accessService.hasPermission(access, permission)) return forbidden(res);

      req.deviceAccess = access;
      req.roomAccess = access;
      req.apartmentAccess = access;
      req.access = access;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

function requireDeviceBodyAccess(permission) {
  return async (req, res, next) => {
    try {
      const deviceId = req.body.device || req.body.deviceId;
      if (!deviceId || !mongoose.Types.ObjectId.isValid(deviceId)) return invalidId(res);

      const access = await accessService.resolveDeviceAccess(req.user, deviceId);
      if (!access) return notFound(res, 'Device');
      if (permission && !accessService.hasPermission(access, permission)) return forbidden(res);

      req.deviceAccess = access;
      req.roomAccess = access;
      req.apartmentAccess = access;
      req.access = access;
      return next();
    } catch (error) {
      return next(error);
    }
  };
}

module.exports = {
  requireFeature,
  requireOrgManagement,
  requireOrgAccess,
  requireApartmentAccess,
  requireRoomAccess,
  requireRoomBodyAccess,
  requireDeviceAccess,
  requireDeviceBodyAccess
};
