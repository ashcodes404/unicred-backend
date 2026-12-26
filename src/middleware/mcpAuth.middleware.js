const { verifyToken } = require("../modules/mcp-tokens/mcp-tokens.service");
const { error } = require("../utils/apiResponse");

/**
 * Authenticates /api/mcp with a personal MCP token and sets req.user.
 *
 * Login JWTs are not accepted here, and MCP tokens are not accepted anywhere
 * else, so a token given to an AI app only ever unlocks the read-only tools.
 */
async function mcpAuth(req, res, next) {
  try {
    const [scheme, token] = (req.headers.authorization || "").split(" ");
    const user = scheme === "Bearer" && token ? await verifyToken(token) : null;
    if (!user) {
      return error(res, 401, "Invalid, expired or revoked MCP token");
    }
    req.user = user;
    next();
  } catch (err) {
    next(err);
  }
}

module.exports = mcpAuth;
