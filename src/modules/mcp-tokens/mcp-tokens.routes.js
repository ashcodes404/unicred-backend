// Personal MCP tokens. Mounted at /api/mcp-tokens.
//
//   POST   /      { name, expiresInDays? }  create one (the token is shown once)
//   GET    /                                list my active tokens
//   DELETE /:id                             revoke one
const express = require("express");
const authenticate = require("../../middleware/auth.middleware");
const { mcpTokenCreateRateLimiter } = require("../../middleware/rateLimit.middleware");
const asyncHandler = require("../../utils/asyncHandler");
const { success } = require("../../utils/apiResponse");
const service = require("./mcp-tokens.service");

const router = express.Router();

router.use(authenticate);

router.post("/", mcpTokenCreateRateLimiter, asyncHandler(async (req, res) => {
  const token = await service.createToken(req.user, req.body);
  return success(res, 201, "Token created. Copy it now: it will not be shown again.", token);
}));

router.get("/", asyncHandler(async (req, res) => {
  return success(res, 200, "Tokens fetched.", await service.listTokens(req.user.userId));
}));

router.delete("/:id", asyncHandler(async (req, res) => {
  await service.revokeToken(req.user, Number(req.params.id) || 0);
  return success(res, 200, "Token revoked.");
}));

module.exports = router;
