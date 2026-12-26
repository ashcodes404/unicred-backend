const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const prisma = require("../src/config/db");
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

test("saving marks cannot delete the marks of students left out", async () => {
  const batch = { schoolId: f.schoolA.id, sessionId: f.session.id, semesterNumber: 3, batchYear: 2024 };
  await prisma.gradingSystem.create({
    data: {
      schoolId: f.schoolA.id, name: "Test scale",
      rules: {
        create: [
          { grade: "P", gradePoint: 10, minMarksPercent: 40, maxMarksPercent: 100 },
          { grade: "F", gradePoint: 0, minMarksPercent: 0, maxMarksPercent: 39.99 },
        ],
      },
    },
  });
  const ids = [f.student.student.id, f.otherStudent.student.id];
  await prisma.studentSessionRegistration.createMany({ data: ids.map((studentId) => ({ ...batch, studentId })) });
  const publication = await prisma.resultPublication.create({ data: { ...batch, departmentId: f.cse.id } });
  const own = { facultyId: f.faculty.faculty.id, subjectId: f.subject.id };
  await prisma.facultyAssignment.create({ data: { ...batch, ...own, departmentId: f.cse.id, assignedByHodId: f.hodCse.id } });
  await prisma.facultyResultSubmission.create({ data: { ...own, schoolId: f.schoolA.id, publicationId: publication.id } });

  const save = (marks) =>
    api("PATCH", `/api/results/submissions/${f.subject.id}`, {
      token: f.faculty.token,
      body: { publicationId: publication.id, marks: marks.map(([studentId, value]) => ({ studentId, marks: value })) },
    });
  const saved = async () =>
    (await prisma.subjectMark.findMany({ where: { publicationId: publication.id }, orderBy: { studentId: "asc" } })).map((m) => m.marks);

  const full = await save([[ids[0], 40], [ids[1], 35]]);
  assert.equal(full.status, 200, full.text);
  assert.equal((await save([[ids[0], 41]])).status, 400);
  assert.deepEqual(await saved(), [40, 35]);
});

test("logging out works without the cookie", async () => {
  const login = await api("POST", "/api/auth/login", { body: { email: f.student.email, password: PASSWORD } });
  const body = { refreshToken: login.json.data.refreshToken };
  assert.equal((await api("POST", "/api/auth/logout", { body })).status, 200);
  assert.equal((await api("POST", "/api/auth/refresh", { body })).status, 401);
});

test("a student can remove an uploaded file but not save a bad link", async () => {
  const achievement = await prisma.achievement.create({
    data: { studentId: f.student.student.id, title: "Winner", category: "Technical", certificateUrl: "https://example.com/c.pdf" },
  });
  const patch = (certificateUrl) =>
    api("PATCH", `/api/achievements/${achievement.id}`, { token: f.student.token, body: { certificateUrl } });
  assert.equal((await patch("javascript:alert(1)")).status, 400);
  assert.equal((await patch(null)).status, 200);
  assert.equal((await prisma.achievement.findUnique({ where: { id: achievement.id } })).certificateUrl, null);
});
