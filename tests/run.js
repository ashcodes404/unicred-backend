// Entry point for `npm test`.
//
// The tests write rows to a real database, so they only ever run against
// TEST_DATABASE_URL, never DATABASE_URL, and only when the database name
// contains "test".
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
require("dotenv").config({ quiet: true });

const url = process.env.TEST_DATABASE_URL;
let databaseName = "";
try {
  databaseName = new URL(url).pathname.slice(1);
} catch {
  // handled by the check below
}

if (!databaseName.toLowerCase().includes("test")) {
  console.error(
    'Set TEST_DATABASE_URL to an empty MySQL database whose name contains "test", e.g.\n' +
      "  TEST_DATABASE_URL=mysql://root:password@localhost:3306/unicred_test npm test"
  );
  process.exit(1);
}

const env = {
  ...process.env,
  DATABASE_URL: url,
  NODE_ENV: "test",
  // Set explicitly so values from a developer's .env are never used.
  REDIS_URL: "",
  JWT_ACCESS_SECRET: "test-only-secret",
  JWT_ACCESS_EXPIRES_IN: "15m",
  RAZORPAY_KEY_ID: "test",
  RAZORPAY_KEY_SECRET: "test",
  RAZORPAY_WEBHOOK_SECRET: "test",
  RESEND_API_KEY: "",
  CLOUDINARY_CLOUD_NAME: "",
  CLOUDINARY_API_KEY: "",
  CLOUDINARY_API_SECRET: "",
  PLATFORM_ADMIN_EMAILS: "platform-owner@unicred.test",
  MCP_RATE_LIMIT_PER_MINUTE: "30",
};

function run(command, args) {
  const { status } = spawnSync(command, args, { stdio: "inherit", env });
  if (status !== 0) process.exit(status ?? 1);
}

const prismaCli = require.resolve("prisma/build/index.js");
run(process.execPath, [prismaCli, "db", "push", "--skip-generate"]);

const files = fs
  .readdirSync(__dirname)
  .filter((name) => name.endsWith(".test.js"))
  .map((name) => path.join(__dirname, name));
run(process.execPath, ["--test", "--test-concurrency=1", ...files]);
