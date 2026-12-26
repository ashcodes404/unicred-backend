const { PrismaClient } = require("@prisma/client");

const prisma = new PrismaClient({
  // Never return password hashes unless a query asks for them explicitly with
  // `omit: { passwordHash: false }` (only login does).
  omit: { user: { passwordHash: true } },
});

module.exports = prisma;