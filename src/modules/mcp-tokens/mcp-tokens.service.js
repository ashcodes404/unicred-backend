// Personal MCP tokens: what a user pastes into an AI app to connect it to
// /api/mcp. Only a hash is stored, so a token can be shown just once.
const crypto = require("crypto");
const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const { isSchoolExpired } = require("../../utils/schoolSubscription");
const { writeAuditLog, AUDIT_EVENTS } = require("../../utils/audit");

const TOKEN_PREFIX = "ucmcp_"; // makes a leaked token easy to recognise
const DEFAULT_EXPIRY_DAYS = 30;
const MAX_EXPIRY_DAYS = 90;
const MAX_ACTIVE_TOKENS = 5;
const DAY_MS = 24 * 60 * 60 * 1000;

const PUBLIC_FIELDS = {
  id: true,
  name: true,
  expiresAt: true,
  lastUsedAt: true,
  createdAt: true,
};

function hashToken(token) {
  return crypto.createHash("sha256").update(token).digest("hex");
}

function activeTokensOf(userId) {
  return { userId, revokedAt: null, expiresAt: { gt: new Date() } };
}

async function createToken(user, { name, expiresInDays = DEFAULT_EXPIRY_DAYS } = {}) {
  if (typeof name !== "string" || !name.trim() || name.trim().length > 100) {
    throw new AppError(400, "name is required (at most 100 characters).");
  }
  if (!Number.isInteger(expiresInDays) || expiresInDays < 1 || expiresInDays > MAX_EXPIRY_DAYS) {
    throw new AppError(400, `expiresInDays must be a whole number from 1 to ${MAX_EXPIRY_DAYS}.`);
  }
  if ((await prisma.mcpToken.count({ where: activeTokensOf(user.userId) })) >= MAX_ACTIVE_TOKENS) {
    throw new AppError(409, `You can have at most ${MAX_ACTIVE_TOKENS} active tokens. Revoke one first.`);
  }

  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
  const record = await prisma.mcpToken.create({
    data: {
      userId: user.userId,
      name: name.trim(),
      tokenHash: hashToken(token),
      expiresAt: new Date(Date.now() + expiresInDays * DAY_MS),
    },
    select: PUBLIC_FIELDS,
  });
  await writeAuditLog({
    userId: user.userId,
    schoolId: user.schoolId,
    action: AUDIT_EVENTS.MCP_TOKEN_CREATED,
    metadata: { tokenId: record.id },
  });
  return { ...record, token };
}

async function listTokens(userId) {
  return prisma.mcpToken.findMany({
    where: activeTokensOf(userId),
    select: PUBLIC_FIELDS,
    orderBy: { createdAt: "desc" },
  });
}

async function revokeToken(user, tokenId) {
  const { count } = await prisma.mcpToken.updateMany({
    where: { id: tokenId, userId: user.userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
  if (count === 0) throw new AppError(404, "Token not found.");
  await writeAuditLog({
    userId: user.userId,
    schoolId: user.schoolId,
    action: AUDIT_EVENTS.MCP_TOKEN_REVOKED,
    metadata: { tokenId },
  });
}

/** Used when the user logs out everywhere or resets their password. */
async function revokeAllMcpTokens(userId) {
  await prisma.mcpToken.updateMany({
    where: { userId, revokedAt: null },
    data: { revokedAt: new Date() },
  });
}

/**
 * Turns a token into the same { userId, role, schoolId } that a login gives,
 * or null if it is not valid. Role and status are read from the database on
 * every request, so a blocked user or changed role takes effect immediately.
 */
async function verifyToken(token) {
  if (!token.startsWith(TOKEN_PREFIX)) return null;

  const record = await prisma.mcpToken.findUnique({
    where: { tokenHash: hashToken(token) },
    include: { user: { include: { school: true } } },
  });
  if (!record || record.revokedAt || record.expiresAt <= new Date()) return null;

  const { user } = record;
  if (!user.isActive || user.deletedAt || isSchoolExpired(user.school)) return null;

  await prisma.mcpToken.update({ where: { id: record.id }, data: { lastUsedAt: new Date() } });
  return { userId: user.id, role: user.role, schoolId: user.schoolId };
}

module.exports = { createToken, listTokens, revokeToken, revokeAllMcpTokens, verifyToken };
