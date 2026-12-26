// Two schools with their own users, so tests can check that nobody can reach
// across a school, department or role boundary.
const crypto = require("node:crypto");
const prisma = require("../../src/config/db");
const { signAccessToken } = require("../../src/utils/jwt");
const { hashPassword } = require("../../src/utils/hash");

const PASSWORD = "Correct-Horse-9";

async function createFixtures() {
  const stamp = crypto.randomBytes(5).toString("hex");
  const passwordHash = await hashPassword(PASSWORD);
  const year = 365 * 24 * 60 * 60 * 1000;

  const createSchool = (label) =>
    prisma.school.create({
      data: {
        name: `School ${label} ${stamp}`,
        domain: `${label}-${stamp}.test`,
        subscriptionStatus: "ACTIVE",
        subscriptionExpiryDate: new Date(Date.now() + year),
      },
    });

  const createUser = async (school, name, role) => {
    const user = await prisma.user.create({
      data: {
        schoolId: school.id,
        email: `${name}-${stamp}@${school.domain}`,
        name,
        role,
        passwordHash,
        emailVerified: true,
      },
    });
    return {
      ...user,
      token: signAccessToken({ userId: user.id, role, schoolId: school.id }),
    };
  };

  const createDepartment = async (school, name, hodName) => {
    const hod = await createUser(school, hodName, "hod");
    const department = await prisma.department.create({
      data: { schoolId: school.id, name, hodUserId: hod.id },
    });
    hod.faculty = await prisma.faculty.create({
      data: { userId: hod.id, schoolId: school.id, departmentId: department.id, designation: "HOD" },
    });
    return { department, hod };
  };

  const createFaculty = async (school, department, name) => {
    const user = await createUser(school, name, "faculty");
    user.faculty = await prisma.faculty.create({
      data: { userId: user.id, schoolId: school.id, departmentId: department.id, designation: "Lecturer" },
    });
    return user;
  };

  const createStudent = async (school, department, name) => {
    const user = await createUser(school, name, "student");
    user.student = await prisma.student.create({
      data: {
        userId: user.id,
        schoolId: school.id,
        departmentId: department.id,
        rollNo: `${name}-${stamp}`,
        branch: department.name,
        batchYear: 2024,
        currentSemester: 3,
        graduationYear: 2028,
      },
    });
    return user;
  };

  const schoolA = await createSchool("a");
  const schoolB = await createSchool("b");
  const admin = await createUser(schoolA, "admin", "admin");
  const { department: cse, hod: hodCse } = await createDepartment(schoolA, "CSE", "hod-cse");
  const { department: ece, hod: hodEce } = await createDepartment(schoolA, "ECE", "hod-ece");
  const faculty = await createFaculty(schoolA, cse, "faculty-cse");
  const student = await createStudent(schoolA, cse, "student-one");
  const otherStudent = await createStudent(schoolA, cse, "student-two");

  const adminB = await createUser(schoolB, "admin-b", "admin");
  const { department: deptB, hod: hodB } = await createDepartment(schoolB, "Mechanical B", "hod-b");
  const studentB = await createStudent(schoolB, deptB, "student-b");
  // Has an account but no student profile yet.
  const newUserB = await createUser(schoolB, "new-user-b", "student");

  const session = await prisma.academicSession.create({
    data: {
      schoolId: schoolA.id,
      departmentId: cse.id,
      name: `Autumn ${stamp}`,
      academicYear: "2026-27",
      semesterType: "odd",
      startDate: new Date(),
      endDate: new Date(Date.now() + year / 2),
      status: "active",
      createdByUserId: hodCse.id,
    },
  });
  const subject = await prisma.subject.create({
    data: { schoolId: schoolA.id, departmentId: cse.id, name: "Algorithms", courseCode: `CS-${stamp}` },
  });

  return {
    stamp, schoolA, schoolB, admin, cse, ece, hodCse, hodEce, faculty, student, otherStudent,
    adminB, deptB, hodB, studentB, newUserB, session, subject,
    createUser, createStudent,
  };
}

module.exports = { createFixtures, PASSWORD };
