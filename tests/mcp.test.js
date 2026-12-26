const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const { Client } = require("@modelcontextprotocol/sdk/client/index.js");
const { StreamableHTTPClientTransport } = require("@modelcontextprotocol/sdk/client/streamableHttp.js");
const prisma = require("../src/config/db");
const { hashOtp } = require("../src/utils/hash");
const { createFixtures } = require("./helpers/fixtures");
const { startServer } = require("./helpers/server");

let f;
let server;
let api;

async function createToken(user, body = { name: "test" }) {
  const res = await api("POST", "/api/mcp-tokens", { token: user.token, body });
  assert.equal(res.status, 201, res.text);
  return res.json.data;
}

async function connect(token) {
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${server.baseUrl}/api/mcp`), {
      requestInit: { headers: { Authorization: `Bearer ${token}` } },
    })
  );
  return client;
}

async function connectAs(user) {
  return connect((await createToken(user)).token);
}

async function call(client, name, args = {}) {
  const result = await client.callTool({ name, arguments: args });
  return { isError: Boolean(result.isError), text: result.content[0].text };
}

const toolNames = async (client) => (await client.listTools()).tools.map((t) => t.name).sort();
const postMcp = (token) =>
  api("POST", "/api/mcp", { token, body: { jsonrpc: "2.0", id: 1, method: "ping" } });

before(async () => {
  f = await createFixtures();
  server = await startServer();
  api = server.api;

  const semester = await prisma.semester.create({
    data: { schoolId: f.schoolA.id, semesterNumber: 1, name: "Semester 1" },
  });
  const cgpa = (user, value) =>
    prisma.cgpaRecord.create({
      data: { studentId: user.student.id, semesterId: semester.id, sgpa: value, cgpa: value, classAverageCgpa: 7, totalCredits: 20 },
    });
  await cgpa(f.student, 8.25);
  await cgpa(f.otherStudent, 5.5);

  await prisma.achievement.create({
    data: {
      studentId: f.student.student.id, title: "Hackathon winner", category: "Technical",
      reviews: { create: { facultyId: f.faculty.faculty.id } },
    },
  });
  await prisma.announcement.create({
    data: {
      schoolId: f.schoolA.id, senderUserId: f.admin.id, scope: "students", title: "Exam dates", content: "Monday",
      recipients: { create: { userId: f.student.id } },
    },
  });
  await prisma.departmentTimetable.createMany({
    data: ["student", "faculty"].map((audience) => ({
      schoolId: f.schoolA.id, departmentId: f.cse.id, audience, title: `${audience} timetable`,
      fileUrl: "https://example.com/t.pdf", uploadedById: f.hodCse.id,
    })),
  });
});
after(() => server?.stop());

describe("authentication", () => {
  test("requests without a valid MCP token are rejected", async () => {
    assert.equal((await postMcp()).status, 401);
    assert.equal((await postMcp("ucmcp_wrong")).status, 401);
  });

  test("a login token does not work on MCP, nor an MCP token on the normal API", async () => {
    assert.equal((await postMcp(f.student.token)).status, 401);
    const { token } = await createToken(f.student);
    assert.equal((await postMcp(token)).status, 200);
    assert.equal((await api("GET", "/api/users/me", { token })).status, 401);
    assert.equal((await api("POST", "/api/mcp-tokens", { token, body: { name: "x" } })).status, 401);
  });

  test("expired and revoked tokens stop working", async () => {
    const expired = await createToken(f.student);
    await prisma.mcpToken.update({ where: { id: expired.id }, data: { expiresAt: new Date(Date.now() - 1000) } });
    assert.equal((await postMcp(expired.token)).status, 401);

    const revoked = await createToken(f.student);
    // Someone else's token cannot be revoked.
    assert.equal((await api("DELETE", `/api/mcp-tokens/${revoked.id}`, { token: f.otherStudent.token })).status, 404);
    assert.equal((await postMcp(revoked.token)).status, 200);
    assert.equal((await api("DELETE", `/api/mcp-tokens/${revoked.id}`, { token: f.student.token })).status, 200);
    assert.equal((await postMcp(revoked.token)).status, 401);
  });

  test("a deactivated user or an expired school loses access", async () => {
    const user = await f.createStudent(f.schoolA, f.cse, "leaver");
    const { token } = await createToken(user);
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    assert.equal((await postMcp(token)).status, 401);

    const { token: tokenB } = await createToken(f.adminB);
    await prisma.school.update({ where: { id: f.schoolB.id }, data: { subscriptionStatus: "EXPIRED" } });
    const res = await postMcp(tokenB);
    await prisma.school.update({ where: { id: f.schoolB.id }, data: { subscriptionStatus: "ACTIVE" } });
    assert.equal(res.status, 401);
  });

  test("logging out everywhere or resetting the password revokes tokens", async () => {
    const user = await f.createStudent(f.schoolA, f.cse, "resetter");
    const first = await createToken(user);
    assert.equal((await api("POST", "/api/auth/logout-all", { token: user.token })).status, 200);
    assert.equal((await postMcp(first.token)).status, 401);

    const second = await createToken(user);
    await prisma.otpVerification.create({
      data: {
        userId: user.id, email: user.email, otpCode: await hashOtp("123456"),
        otpType: "PASSWORD_RESET", expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const reset = await api("POST", "/api/auth/reset-password", {
      body: { email: user.email, otp: "123456", newPassword: "Another-Horse-9" },
    });
    assert.equal(reset.status, 200, reset.text);
    assert.equal((await postMcp(second.token)).status, 401);
  });

  test("tokens are stored hashed, shown once and limited", async () => {
    const user = await f.createStudent(f.schoolA, f.cse, "collector");
    const created = await createToken(user);
    const row = await prisma.mcpToken.findUnique({ where: { id: created.id } });
    assert.ok(!JSON.stringify(row).includes(created.token));
    const list = await api("GET", "/api/mcp-tokens", { token: user.token });
    assert.equal(list.json.data.length, 1);
    assert.doesNotMatch(list.text, /ucmcp_|tokenHash/);

    for (const body of [{}, { name: "x", expiresInDays: 0 }, { name: "x", expiresInDays: 365 }]) {
      assert.equal((await api("POST", "/api/mcp-tokens", { token: user.token, body })).status, 400);
    }
    for (let i = 0; i < 4; i++) await createToken(user);
    assert.equal((await api("POST", "/api/mcp-tokens", { token: user.token, body: { name: "x" } })).status, 409);
  });
});

describe("tools", () => {
  test("each role sees only its own tools", async () => {
    const everyone = ["list_announcements", "list_departments"];
    assert.deepEqual(await toolNames(await connectAs(f.admin)), everyone);
    assert.deepEqual(await toolNames(await connectAs(f.student)), ["get_my_cgpa", ...everyone, "list_timetable_documents"]);
    assert.deepEqual(await toolNames(await connectAs(f.faculty)), [
      "list_announcements", "list_assigned_achievements", "list_departments", "list_timetable_documents",
    ]);
  });

  test("a student cannot call a faculty tool by name", async () => {
    const { isError, text } = await call(await connectAs(f.student), "list_assigned_achievements");
    assert.ok(isError);
    assert.doesNotMatch(text, /Hackathon/);
  });

  test("a student gets only their own CGPA, whatever they ask for", async () => {
    const client = await connectAs(f.otherStudent);
    const { text } = await call(client, "get_my_cgpa", { studentId: f.student.student.id, userId: f.student.id });
    assert.deepEqual(JSON.parse(text), [{ semester: 1, sgpa: 5.5, cgpa: 5.5, totalCredits: 20 }]);
  });

  test("one school cannot see another school's data", async () => {
    const client = await connectAs(f.hodB);
    const departments = JSON.parse((await call(client, "list_departments", { schoolId: f.schoolA.id })).text);
    assert.deepEqual(departments, [{ id: f.deptB.id, name: "Mechanical B" }]);
    const { announcements } = JSON.parse((await call(client, "list_announcements")).text);
    assert.deepEqual(announcements, []);
    assert.deepEqual(JSON.parse((await call(client, "list_timetable_documents")).text), []);
  });

  test("tools return the expected data and nothing sensitive", async () => {
    const faculty = await connectAs(f.faculty);
    const achievements = await call(faculty, "list_assigned_achievements");
    const [item] = JSON.parse(achievements.text).achievements;
    assert.equal(item.title, "Hackathon winner");
    assert.equal(item.student, "student-one");

    const student = await connectAs(f.student);
    const announcements = await call(student, "list_announcements");
    assert.equal(JSON.parse(announcements.text).announcements[0].title, "Exam dates");
    const timetables = await call(student, "list_timetable_documents");
    assert.deepEqual(JSON.parse(timetables.text).map((d) => d.title), ["student timetable"]);

    for (const { text } of [achievements, announcements, timetables]) {
      assert.doesNotMatch(text, /password|@|phone/i);
    }
  });

  test("invalid input is refused", async () => {
    const { isError } = await call(await connectAs(f.faculty), "list_announcements", { limit: 100000 });
    assert.ok(isError);
  });

  test("tool calls are recorded", async () => {
    await call(await connectAs(f.hodEce), "list_departments");
    const log = await prisma.auditLog.findFirst({ where: { userId: f.hodEce.id, action: "MCP_TOOL_CALLED" } });
    assert.deepEqual(log.metadata, { tool: "list_departments" });
  });
});

test("too many requests from one user are blocked, without affecting others", async () => {
  const user = await f.createStudent(f.schoolA, f.cse, "looper");
  const { token } = await createToken(user);
  for (let i = 0; i < 60; i++) assert.equal((await postMcp(token)).status, 200);
  assert.equal((await postMcp(token)).status, 429);
  assert.equal((await postMcp((await createToken(f.hodCse)).token)).status, 200);
});
