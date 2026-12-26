const prisma = require("../config/db");
const { PLATFORM_ADMIN_EMAILS } = require("../config/env");
const { error } = require("../utils/apiResponse");

/**
 * Allows only UniCred platform owners (PLATFORM_ADMIN_EMAILS).
 *
 * The "admin" role means "admin of one school", so it must not grant access to
 * platform-wide data such as coupons. Must run AFTER auth.middleware.js.
 */
async function requirePlatformAdmin(req, res, next) {
  try {
    const user = await prisma.user.findFirst({
      where: { id: req.user.userId, role: "admin", isActive: true, deletedAt: null },
      select: { email: true },
    });
    if (!user || !PLATFORM_ADMIN_EMAILS.includes(user.email.toLowerCase())) {
      return error(res, 403, "You do not have permission to access this resource");
    }
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = requirePlatformAdmin;
