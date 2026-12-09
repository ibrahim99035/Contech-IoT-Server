const SubscriptionLimiter = require('../utils/subscriptionLimiter');

/**
 * Middleware to check apartment creation limits
 */
exports.checkApartmentLimits = async (req, res, next) => {
  try {
    // An organization-backed unit is paid for by the organization's plan, not
    // by the personal plan of the manager creating it.
    const organizationId = req.body.organizationId || req.body.organization || null;
    const result = await SubscriptionLimiter.canCreateApartment(req.user._id, organizationId);
    
    if (!result.canCreate) {
      return res.status(403).json({
        success: false,
        message: result.message,
        current: result.current,
        limits: result.limits,
        billingAccount: result.billingAccount
      });
    }
    
    next();
  } catch (error) {
    // The limiter raises business-rule failures (missing apartment/room,
    // no active subscription) with a status attached. Those are refusals,
    // not server faults, so do not report them as 500.
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * Middleware to check room creation limits
 */
exports.checkRoomLimits = async (req, res, next) => {
  try {
    const result = await SubscriptionLimiter.canCreateRoom(req.user._id, req.body.apartment);
    
    if (!result.canCreate) {
      return res.status(403).json({
        success: false,
        message: result.message,
        current: result.current,
        limit: result.limit
      });
    }
    
    next();
  } catch (error) {
    // The limiter raises business-rule failures (missing apartment/room,
    // no active subscription) with a status attached. Those are refusals,
    // not server faults, so do not report them as 500.
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * Middleware to check device creation limits
 */
exports.checkDeviceLimits = async (req, res, next) => {
  try {
    const result = await SubscriptionLimiter.canCreateDevice(req.user._id, req.body.room);
    
    if (!result.canCreate) {
      return res.status(403).json({
        success: false,
        message: result.message,
        current: result.current,
        limit: result.limit
      });
    }
    
    next();
  } catch (error) {
    // The limiter raises business-rule failures (missing apartment/room,
    // no active subscription) with a status attached. Those are refusals,
    // not server faults, so do not report them as 500.
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};

/**
 * Middleware to check task creation limits
 */
exports.checkTaskLimits = async (req, res, next) => {
  try {
    const result = await SubscriptionLimiter.canCreateTask(req.user._id, req.body.device);
    
    if (!result.canCreate) {
      return res.status(403).json({
        success: false,
        message: result.message,
        current: result.current,
        limits: result.limits
      });
    }
    
    next();
  } catch (error) {
    // The limiter raises business-rule failures (missing apartment/room,
    // no active subscription) with a status attached. Those are refusals,
    // not server faults, so do not report them as 500.
    res.status(error.statusCode || 500).json({ success: false, message: error.message });
  }
};