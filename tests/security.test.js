const { test, before, after, describe } = require("node:test");
const assert = require("node:assert/strict");
const prisma = require("../src/config/db");
const { hashOtp, hashRefreshToken, generateRefreshToken } = require("../src/utils/hash");
const { createFixtures, PASSWORD } = require("./helpers/fixtures");
const { startServer } = require("./helpers/server");

let f;
let server;
let api;

before(async () => {
  f = await createFixtures();
  server = await startServer();
  api = server.api;
});
after(() => server?.stop());

describe("password hashes never leave the server", () => {
  const cases = [
    ["faculty list, as a student", () => ["/api/faculties", f.student]],
    ["faculty detail, as a student", () => [`/api/faculties/${f.faculty.faculty.id}`, f.student]],
    ["department detail, as a student", () => [`/api/departments/${f.cse.id}`, f.student]],
    ["student list, as faculty", () => ["/api/students", f.faculty]],
    ["student detail, as admin", () => [`/api/students/${f.student.student.id}`, f.admin]],
    ["student filter, as HOD", () => ["/api/students/filter", f.hodCse]],
    ["own student profile", () => ["/api/students/profile/me", f.student]],
    ["user list, as admin", () => ["/api/users", f.admin]],
  ];
  for (const [name, build] of cases) {
    test(name, async () => {
      const [path, user] = build();
      const res = await api("GET", path, { token: user.token });
      assert.equal(res.status, 200, res.text);
      assert.doesNotMatch(res.text, /passwordHash|\$2[aby]\$/);
    });
  }
});

describe("coupons are managed by the platform owner only", () => {
  const body = () => ({ code: `FREE-${f.stamp}`, type: "percentage", value: 100 });

  test("a school admin cannot create or list coupons", async () => {
    assert.equal((await api("POST", "/api/admin/coupons", { token: f.admin.token, body: body() })).status, 403);
    assert.equal((await api("GET", "/api/admin/coupons", { token: f.admin.token })).status, 403);
  });

  test("the platform owner can", async () => {
    const email = "platform-owner@unicred.test";
    await prisma.user.deleteMany({ where: { email } });
    const owner = await f.createUser(f.schoolA, "owner", "admin");
    await prisma.user.update({ where: { id: owner.id }, data: { email } });
    const res = await api("POST", "/api/admin/coupons", { token: owner.token, body: body() });
    assert.equal(res.status, 201, res.text);
  });
});

describe("schools are isolated", () => {
  const profile = (userId, departmentId) => ({
    userId, departmentId, rollNo: `X-${f.stamp}`, branch: "X", batchYear: 2024, currentSemester: 1, graduationYear: 2028,
  });

  test("an admin cannot attach a student profile to another school's user", async () => {
    const res = await api("POST", "/api/students", { token: f.admin.token, body: profile(f.newUserB.id, f.cse.id) });
    assert.equal(res.status, 400, res.text);
    assert.equal(await prisma.student.count({ where: { userId: f.newUserB.id } }), 0);
  });

  test("a student cannot be moved into another school's department", async () => {
    const res = await api("PUT", `/api/students/${f.student.student.id}`, {
      token: f.admin.token, body: { departmentId: f.deptB.id },
    });
    assert.equal(res.status, 400, res.text);
    const row = await prisma.student.findUnique({ where: { id: f.student.student.id } });
    assert.equal(row.departmentId, f.cse.id);
  });

  test("results cannot be published against another school's session", async () => {
    const res = await api("POST", "/api/results/publications", {
      token: f.hodB.token, body: { sessionId: f.session.id, batchYear: 2024, semesterNumber: 3 },
    });
    assert.equal(res.status, 404, res.text);
  });
});

describe("a HOD can only change their own department", () => {
  test("session registration and detention", async () => {
    const body = {
      studentId: f.student.student.id, studentIds: [f.student.student.id],
      sessionId: f.session.id, semesterNumber: 3, batchYear: 2024,
    };
    const single = await api("POST", "/api/studentReg/register-session", { token: f.hodEce.token, body });
    assert.equal(single.status, 404, single.text);
    await api("POST", "/api/studentReg/register-session/bulk", { token: f.hodEce.token, body });
    assert.equal(await prisma.studentSessionRegistration.count({ where: { studentId: body.studentId } }), 0);

    const own = await api("POST", "/api/studentReg/register-session/bulk", { token: f.hodCse.token, body });
    assert.equal(own.status, 201, own.text);
    const registration = await prisma.studentSessionRegistration.findFirstOrThrow({ where: { studentId: body.studentId } });

    const detain = `/api/studentReg/registration/${registration.id}/detain`;
    assert.equal((await api("PATCH", detain, { token: f.hodEce.token })).status, 404);
    assert.equal((await api("PATCH", detain, { token: f.hodCse.token })).status, 200);
    const undetain = `/api/studentReg/registration/${registration.id}/undetain`;
    assert.equal((await api("PATCH", undetain, { token: f.hodEce.token })).status, 404);
    assert.equal((await api("PATCH", undetain, { token: f.hodCse.token })).status, 200);

    const path = `/api/studentReg/session/${f.session.id}`;
    const foreign = await api("GET", path, { token: f.hodEce.token });
    assert.deepEqual(foreign.json.data, []);
    const mine = await api("GET", path, { token: f.hodCse.token });
    assert.equal(mine.json.data.length, 1);
  });

  test("course offerings", async () => {
    const offering = await prisma.courseOffering.create({
      data: {
        schoolId: f.schoolA.id, sessionId: f.session.id, subjectId: f.subject.id,
        departmentId: f.cse.id, semesterNumber: 3, batchYear: 2024,
      },
    });
    const path = `/api/courses/offerings/${offering.id}`;
    assert.equal((await api("DELETE", path, { token: f.hodEce.token })).status, 404);
    assert.equal((await api("DELETE", path, { token: f.hodCse.token })).status, 200);
  });

  test("faculty assignments", async () => {
    const assignment = await prisma.facultyAssignment.create({
      data: {
        schoolId: f.schoolA.id, sessionId: f.session.id, facultyId: f.faculty.faculty.id, subjectId: f.subject.id,
        departmentId: f.cse.id, semesterNumber: 3, batchYear: 2024, assignedByHodId: f.hodCse.id,
      },
    });
    const path = `/api/faculty-assignments/${assignment.id}`;
    const body = { semesterNumber: 4 };
    assert.equal((await api("PATCH", path, { token: f.hodEce.token, body })).status, 404);
    assert.equal((await api("DELETE", path, { token: f.hodEce.token })).status, 404);
    // A HOD's own assignment cannot be handed to another department's faculty.
    const foreign = await api("PATCH", path, { token: f.hodCse.token, body: { facultyId: f.hodEce.faculty.id } });
    assert.equal(foreign.status, 400, foreign.text);
    assert.equal((await api("PATCH", path, { token: f.hodCse.token, body })).status, 200);
    assert.equal((await api("DELETE", path, { token: f.hodCse.token })).status, 200);
  });

  test("timetables", async () => {
    const timetable = await prisma.timetable.create({
      data: { schoolId: f.schoolA.id, sessionId: f.session.id, departmentId: f.cse.id, batchYear: 2024, semesterNumber: 3 },
    });
    const base = `/api/timetables/${timetable.id}`;
    const as = (user, method, path, body) => api(method, path, { token: user.token, body });
    assert.equal((await as(f.hodEce, "PATCH", base, { semesterNumber: 5 })).status, 404);
    assert.equal((await as(f.hodEce, "POST", `${base}/slots`, {})).status, 404);
    assert.equal((await as(f.hodEce, "PATCH", `${base}/slots/1`, {})).status, 404);
    assert.equal((await as(f.hodEce, "DELETE", `${base}/slots/1`)).status, 404);
    assert.equal((await as(f.hodEce, "PATCH", `${base}/submit`)).status, 404);
    assert.equal((await as(f.hodEce, "PATCH", `${base}/resubmit`)).status, 404);
    assert.equal((await as(f.hodCse, "PATCH", base, { semesterNumber: 5 })).status, 200);
    assert.equal((await as(f.hodCse, "PATCH", `${base}/submit`)).status, 200);
  });

  test("reappear applications", async () => {
    const application = await prisma.reappearApplication.create({
      data: {
        schoolId: f.schoolA.id, studentId: f.student.student.id, subjectId: f.subject.id,
        sessionId: f.session.id, semesterNumber: 3, reason: "test",
      },
    });
    const base = `/api/reappear/applications/${application.id}`;
    const body = { comment: "no" };
    assert.equal((await api("PATCH", `${base}/approve`, { token: f.hodEce.token, body })).status, 404);
    assert.equal((await api("PATCH", `${base}/reject`, { token: f.hodEce.token, body })).status, 404);
    assert.equal((await api("PATCH", `${base}/reject`, { token: f.hodCse.token, body })).status, 200);
  });
});

describe("login and sessions", () => {
  test("the right password works and a wrong one does not", async () => {
    const ok = await api("POST", "/api/auth/login", { body: { email: f.otherStudent.email, password: PASSWORD } });
    assert.equal(ok.status, 200, ok.text);
    const bad = await api("POST", "/api/auth/login", { body: { email: f.otherStudent.email, password: "nope" } });
    assert.equal(bad.status, 401);
  });

  test("account status is not revealed without the password", async () => {
    const user = await f.createUser(f.schoolA, "inactive", "student");
    await prisma.user.update({ where: { id: user.id }, data: { isActive: false } });
    const wrong = await api("POST", "/api/auth/login", { body: { email: user.email, password: "nope" } });
    assert.equal(wrong.status, 401);
    const right = await api("POST", "/api/auth/login", { body: { email: user.email, password: PASSWORD } });
    assert.equal(right.status, 403);
  });

  test("one user's failed logins do not lock out others on the same network", async () => {
    let last;
    for (let i = 0; i < 6; i++) {
      last = await api("POST", "/api/auth/login", { body: { email: f.faculty.email, password: "nope" } });
    }
    assert.equal(last.status, 429);
    const other = await api("POST", "/api/auth/login", { body: { email: f.hodCse.email, password: PASSWORD } });
    assert.equal(other.status, 200, other.text);
  });

  test("a non-admin cannot refresh once the school's subscription has expired", async () => {
    const raw = generateRefreshToken();
    await prisma.refreshToken.create({
      data: {
        userId: f.studentB.id, tokenHash: hashRefreshToken(raw), family: `fam-${f.stamp}`,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await prisma.school.update({ where: { id: f.schoolB.id }, data: { subscriptionStatus: "EXPIRED" } });
    const res = await api("POST", "/api/auth/refresh", { body: { refreshToken: raw } });
    await prisma.school.update({ where: { id: f.schoolB.id }, data: { subscriptionStatus: "ACTIVE" } });
    assert.equal(res.status, 403, res.text);
  });

  test("weak passwords are rejected on sign-up and reset", async () => {
    const signUp = await api("POST", "/api/auth/register", {
      body: { email: `weak-${f.stamp}@${f.schoolA.domain}`, password: "123", name: "Weak" },
    });
    assert.equal(signUp.status, 400, signUp.text);

    await prisma.otpVerification.create({
      data: {
        userId: f.otherStudent.id, email: f.otherStudent.email, otpCode: await hashOtp("123456"),
        otpType: "PASSWORD_RESET", expiresAt: new Date(Date.now() + 60_000),
      },
    });
    const reset = (newPassword) =>
      api("POST", "/api/auth/reset-password", { body: { email: f.otherStudent.email, otp: "123456", newPassword } });
    assert.equal((await reset("123")).status, 400);
    assert.equal((await reset("Another-Horse-9")).status, 200);
  });
});

describe("input and error handling", () => {
  test("unexpected errors do not reveal internals", async () => {
    const res = await api("POST", "/api/students", {
      token: f.admin.token,
      body: { userId: { gt: 0 }, departmentId: f.cse.id, rollNo: "1", branch: "x", batchYear: 1, currentSemester: 1, graduationYear: 1 },
    });
    assert.ok(res.status >= 400);
    assert.doesNotMatch(res.text, /prisma|invocation|\/src\//i);
  });

  test("profile links must be http(s) URLs", async () => {
    const put = (linkedinUrl) => api("PUT", "/api/users/me", { token: f.student.token, body: { linkedinUrl } });
    assert.equal((await put("javascript:alert(1)")).status, 400);
    assert.equal((await put("https://linkedin.com/in/someone")).status, 200);
    assert.equal((await put("")).status, 200);
  });

  test("an upload's content must match its type", async () => {
    const form = new FormData();
    form.append("file", new Blob(["<script>alert(1)</script>"], { type: "image/png" }), "x.png");
    const res = await fetch(`${server.baseUrl}/api/uploads`, {
      method: "POST", headers: { Authorization: `Bearer ${f.student.token}` }, body: form,
    });
    assert.equal(res.status, 400);
  });
});
