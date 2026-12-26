const userRepository = require("./users.repository");
const { isValidUrl } = require("../../utils/validators");
const { cached, invalidate } = require("../../utils/cache");
const { parsePagination, buildPaginationMeta } = require("../../utils/pagination");

/**
 * USER SERVICE
 *
 * Responsibilities:
 * - Business logic
 * - Validation
 * - Orchestration
 *
 * Never:
 * - Read req.body
 * - Read req.params
 * - Send HTTP responses
 *
 * =====================================================
 * AUTHORIZATION MODEL FOR THIS RESOURCE
 * =====================================================
 *
 * SELF ("/me" routes):
 *   Any authenticated role can view and edit their own
 *   User record — but only the identity fields below.
 *   This is where Faculty/Student self-editing of
 *   bio, photo, and contact links actually happens
 *   (Faculty/Student tables themselves stay
 *   admin-managed only).
 *
 * ADMIN routes:
 *   List/view any user in the school, and deactivate
 *   an account. Role itself is NEVER editable after
 *   registration — changing it would orphan whatever
 *   Student/Faculty row already exists for that user.
 */

/**
 * Fields a user is allowed to edit on themselves.
 *
 * Everything else on the User table (email, role,
 * schoolId, isActive, passwordHash, emailVerified) is
 * either admin-only or belongs to a dedicated flow
 * (auth/email-verification) outside this module.
 */
const SELF_EDITABLE_FIELDS = [
  "name",
  "bio",
  "profilePhotoUrl",
  "linkedinUrl",
  "githubUrl",
  "portfolioUrl",
  "phoneNumber",
];

/**
 * =====================================================
 * GET OWN PROFILE
 * =====================================================
 */
async function getOwnProfile(currentUser) {
  const user = await cached(
    `usr:profile:${currentUser.userId}`,
    null,
    () => userRepository.findByUserId(currentUser.userId),
    `usr:profile:${currentUser.userId}`
  );

  if (!user) {
    throw new Error("User not found");
  }

  return user;
}

/**
 * =====================================================
 * UPDATE OWN PROFILE
 * =====================================================
 *
 * Whitelists the request body down to
 * SELF_EDITABLE_FIELDS before writing.
 *
 * Uses `!== undefined` (not a truthy check) so that a
 * user can intentionally clear a field — e.g. submitting
 * bio: "" to remove their bio — without it being
 * silently ignored.
 */
async function updateOwnProfile(currentUser, updateData) {
  const whitelisted = {};

  for (const field of SELF_EDITABLE_FIELDS) {
    if (updateData[field] !== undefined) {
      whitelisted[field] = updateData[field];
    }
  }

  // These are rendered as links, so only allow http(s). Empty clears the field.
  for (const field of ["profilePhotoUrl", "linkedinUrl", "githubUrl", "portfolioUrl"]) {
    if (whitelisted[field] && !isValidUrl(whitelisted[field])) {
      throw new Error(`${field} must be a valid http(s) URL.`);
    }
  }

  await userRepository.updateSelf(
    currentUser.userId,
    whitelisted
  );

  await invalidate(`usr:profile:${currentUser.userId}`);

  return userRepository.findByUserId(currentUser.userId);
}

/**
 * =====================================================
 * GET ALL USERS (Admin)
 * =====================================================
 *
 * role is optional — e.g. ?role=faculty to see only
 * faculty accounts.
 */
// BUG FIX (unbounded list): this is the broadest table in the app (every
// student+faculty+admin in a school combined) and used to return every row
// in one response. Now paginated the same way invoices/students already are.
async function getAllUsers(schoolId, role, query = {}) {
  const { page, limit, skip } = parsePagination(query);
  const { rows, total } = await cached(
    `usr:${schoolId}:all:${role ?? ""}:${page}:${limit}`,
    null,
    () => userRepository.findAllBySchool(schoolId, role, { skip, limit }),
    `usr:${schoolId}`
  );
  return { users: rows, pagination: buildPaginationMeta(page, limit, total) };
}

/**
 * =====================================================
 * GET USER BY ID (Admin)
 * =====================================================
 */
async function getUserById(userId, schoolId) {
  const user = await cached(
    `usr:${schoolId}:one:${userId}`,
    null,
    () => userRepository.findById(userId, schoolId),
    `usr:${schoolId}`
  );

  if (!user) {
    throw new Error("User not found");
  }

  return user;
}

/**
 * =====================================================
 * DEACTIVATE USER (Admin)
 * =====================================================
 *
 * Soft delete. The user can no longer log in
 * (auth.middleware should reject deletedAt != null /
 * isActive === false at login), but their historical
 * records stay intact.
 */
async function deactivateUser(userId, schoolId) {
  const existingUser = await userRepository.findById(
    userId,
    schoolId
  );

  if (!existingUser) {
    throw new Error("User not found");
  }

  await userRepository.deactivateUser(userId, schoolId);

  /**
   * Close the stateless-JWT window: kill every refresh
   * token this user holds so they can't mint new access
   * tokens after being deactivated, even if their current
   * access token hasn't expired yet.
   */
  await userRepository.revokeAllRefreshTokens(userId);

  await invalidate(`usr:${schoolId}`);
  await invalidate(`usr:profile:${userId}`);

  return {
    success: true,
    message: "User deactivated successfully",
  };
}

module.exports = {
  getOwnProfile,
  updateOwnProfile,
  getAllUsers,
  getUserById,
  deactivateUser,
};