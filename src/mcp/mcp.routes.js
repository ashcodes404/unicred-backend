// The MCP endpoint. Mounted at /api/mcp.
const express = require("express");
const { StreamableHTTPServerTransport } = require("@modelcontextprotocol/sdk/server/streamableHttp.js");
const mcpAuth = require("../middleware/mcpAuth.middleware");
const { mcpRateLimiter } = require("../middleware/rateLimit.middleware");
const asyncHandler = require("../utils/asyncHandler");
const createMcpServer = require("./mcp.server");

const router = express.Router();

// Stateless: every request gets its own server, so users never share state.
router.post("/", mcpAuth, mcpRateLimiter, asyncHandler(async (req, res) => {
  const server = createMcpServer(req.user);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  res.on("close", () => server.close());
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}));

// There are no sessions to stream (GET) or end (DELETE).
router.all("/", (req, res) => res.status(405).set("Allow", "POST").end());

module.exports = router;
