// src/modules/results/results.service.js

const prisma = require("../../config/db");
const AppError = require("../../utils/AppError");
const { notify } = require("../../utils/notify");
const { computeGrade, computeRelativeGrades } = require("../../utils/grading");
const gradingRepo = require("../grading/grading.repository");
const repo = require("./results.repository");
const sessionRepo = require("../academic-sessions/academic-sessions.repository");
const { enqueueResultsPublish } = require("../../queues/results.queue");

// ─── Valid Status Transitions ─────────────────────────────────────────────────
// Maps current status → allowed next statuses
const VALID_TRANSITIONS = {
  draft: ["under_review"],
  under_review: ["frozen"],
  frozen: ["published", "under_review"], // can unfreeze for corrections
  published: [],
};

// ─── Publications ─────────────────────────────────────────────────────────────

async function createPublication(schoolId, sessionId, departmentId, batchYear, semesterNumber) {
  const session = await sessionRepo.findByIdForAnyRole(sessionId, schoolId);
  if (!session) throw new AppError(404, "Academic session not found.");
  const existing = await repo.findPublicationDuplicate(schoolId, sessionId, departmentId, batchYear, semesterNumber);
  if (existing) throw new AppError(409, "A publication already exists for this session, dept, batch, and semester");

  return repo.createPublication(schoolId, sessionId, departmentId, batchYear, semesterNumber);
}

async function getPublications(schoolId, departmentId) {
  const pubs = await repo.getPublicationsByDept(schoolId, departmentId);

  // Attach completion % to each publication
  return pubs.map((p) => {
    const total = p.facultyResultSubmissions.length;
    const submitted = p.facultyResultSubmissions.filter((s) => s.isSubmitted).length;
    return { ...p, submittedCount: submitted, totalSubjects: total, completionPercent: total ? Math.round((submitted / total) * 100) : 0 };
  });
}

/**
 * WHAT: Confirms a publication actually belongs to the caller's own
 *       department, not just their school.
 * WHY: schoolId alone isn't enough — a school can have several departments,
 *      each with its own HOD, and a publication belongs to exactly one of
 *      them. Without this check, any hod/faculty in the school could view
 *      or manage another department's publication just by guessing/
 *      incrementing the :id. Throws 404 (not 403) so a mismatched
 *      department can't even confirm the id exists, same convention as
 *      every other cross-tenant check in this app.
 * @param {object} pub - a row from repo.getPublicationById (has departmentId)
 * @param {number} departmentId - the caller's own department (req.faculty.departmentId)
 */
function assertPublicationInDepartment(pub, departmentId) {
  if (pub.departmentId !== departmentId) {
    throw new AppError(404, "Publication not found");
  }
}

async function getPublication(id, schoolId, departmentId) {
  const pub = await repo.getPublicationById(id, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");
  assertPublicationInDepartment(pub, departmentId);

  const total = pub.facultyResultSubmissions.length;
  const submitted = pub.facultyResultSubmissions.filter((s) => s.isSubmitted).length;
  return { ...pub, submittedCount: submitted, totalSubjects: total, completionPercent: total ? Math.round((submitted / total) * 100) : 0 };
}

async function transitionStatus(publicationId, schoolId, newStatus, hodUserId, departmentId) {
  const pub = await repo.getPublicationById(publicationId, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");
  assertPublicationInDepartment(pub, departmentId);

  const allowed = VALID_TRANSITIONS[pub.status] || [];
  if (!allowed.includes(newStatus)) {
    throw new AppError(400, `Cannot move from "${pub.status}" to "${newStatus}". Allowed: ${allowed.join(", ") || "none"}`);
  }

  // Publishing requires all subjects to be submitted first
  if (newStatus === "published") {
    const pending = await repo.getPendingSubmissions(publicationId, schoolId);
    if (pending.length > 0) {
      throw new AppError(400, `Cannot publish — ${pending.length} subject(s) still pending submission`);
    }

    // The actual SGPA/CGPA recompute + notification fan-out can touch
    // hundreds of students, so it runs as a background job — this request
    // returns immediately. The publication's status flips to "published"
    // only once that job finishes (see results-publish.processor.js).
    await enqueueResultsPublish({ publicationId, schoolId, hodUserId });

    return { ...pub, publishing: true };
  }

  return repo.updatePublicationStatus(publicationId, newStatus, hodUserId);
}

// ─── Mark Upload ──────────────────────────────────────────────────────────────

async function submitMarks(facultyId, schoolId, publicationId, subjectId, marks, isReappear = false) {
  const pub = await repo.getPublicationById(publicationId, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");

  // For NORMAL marks: block if frozen or published.
  // For REAPPEAR marks: allow even when published — reappear happens AFTER publish.
  if (!isReappear && (pub.status === "frozen" || pub.status === "published")) {
    throw new AppError(403, "Publication is frozen/published. Ask HOD to unfreeze.");
  }

  // Reappear marks can only be submitted on an already-published result
  if (isReappear && pub.status !== "published") {
    throw new AppError(403, "Reappear marks can only be submitted after the result is published.");
  }

  // Verify faculty is assigned to this subject
  const assignment = await prisma.facultyAssignment.findFirst({
    where: { schoolId, sessionId: pub.sessionId, facultyId, subjectId, batchYear: pub.batchYear, semesterNumber: pub.semesterNumber },
  });
  if (!assignment) throw new AppError(403, "You are not assigned to this subject for this session");

  // Get subject to validate marks + passingMarks
  const subject = await prisma.subject.findFirst({ where: { id: subjectId, schoolId } });
  if (!subject) throw new AppError(404, "Subject not found");

  // BUG FIX: a non-finite value (undefined/null/NaN from a bad client
  // payload) used to silently pass this check — `NaN < 0` and `NaN > x` are
  // both false in JS — and only failed later as an unhandled Prisma type
  // error (Float column) instead of a clean 400 here.
  const bad = marks.find(
    (m) => typeof m.marks !== "number" || !Number.isFinite(m.marks) || m.marks < 0 || m.marks > subject.totalMarks
  );
  if (bad) throw new AppError(400, `Marks must be a number between 0 and ${subject.totalMarks}. Invalid: ${bad.marks}`);

  // BUG FIX: without this, a faculty could submit a mark for ANY
  // Student.id in the whole database — Student.id is a globally unique
  // autoincrement PK, not scoped per call — including a student belonging
  // to a completely different school. Confirming every studentId is
  // actually registered for THIS publication's session/batch/semester
  // closes that cross-tenant write.
  const registeredStudentIds = new Set(
    await repo.getRegisteredStudentIds(schoolId, pub.sessionId, pub.batchYear, pub.semesterNumber)
  );
  const unregistered = marks.find((m) => !registeredStudentIds.has(m.studentId));
  if (unregistered) {
    throw new AppError(400, `Student ${unregistered.studentId} is not registered for this publication's session/batch/semester.`);
  }

  // Saving replaces all of the subject's marks, so a partial list would delete
  // the marks of everyone left out.
  if (!isReappear) {
    const sent = new Set(marks.map((m) => m.studentId));
    const missing = [...registeredStudentIds].filter((id) => !sent.has(id)).length;
    if (missing > 0) throw new AppError(400, `Marks are missing for ${missing} student(s).`);
  }

  // Get school's active grading system
  const gradingSystem = await gradingRepo.getActiveSystemForSchool(schoolId);
  if (!gradingSystem) throw new AppError(500, "No grading system found");

  // Compute grade for each student. Which METHOD is used (absolute fixed
  // bands vs. relative/curved) is read fresh from School.gradingMethod on
  // every call — so a school that switches methods only affects marks
  // submitted from that point on, never anything already stored.
  //
  // Reappear marks ALWAYS use absolute grading, regardless of the
  // school's general setting: a reappear cohort is only the small group
  // of students who already failed and got approved to retake — curving
  // grades against just that group would be statistically meaningless
  // (and unfair, since it could manufacture new "failures" within an
  // already-struggling group). Relative grading only makes sense against
  // a subject's normal, full attempt.
  const schoolGradingMethod = isReappear ? "absolute" : await gradingRepo.getGradingMethod(schoolId);

  const gradedMarks =
    schoolGradingMethod === "relative"
      ? computeRelativeGrades(marks, subject.totalMarks, subject.passingMarks, gradingSystem.rules)
      : marks.map((m) => ({ ...m, ...computeGrade(m.marks, subject.totalMarks, subject.passingMarks, gradingSystem.rules) }));

  const marksWithGrades = gradedMarks.map((m) => ({
    studentId: m.studentId,
    marks: m.marks,
    grade: m.grade,
    gradePoint: m.gradePoint,
    gradingSystemId: gradingSystem.id,
  }));

  const semester = await repo.getOrCreateSemester(schoolId, pub.semesterNumber);

  const { allSubmitted, totalSubjects } = await repo.upsertMarks(
    publicationId, facultyId, subjectId, semester.id, marksWithGrades, isReappear
  );

  // If all subjects submitted → notify HOD
  if (allSubmitted) {
    const dept = await prisma.department.findFirst({ where: { id: pub.departmentId }, select: { hodUserId: true } });
    if (dept?.hodUserId) {
      await notify(
        dept.hodUserId,
        "RESULT_COMPILATION_COMPLETE",
        `All ${totalSubjects} subjects submitted for Semester ${pub.semesterNumber}. Ready for review.`,
        `/results/publications/${publicationId}`
      );
    }
  }

  // For REAPPEAR marks: recompute each student's CGPA and notify them.
  // (The original failing mark was already invalidated when HOD approved the reappear.)
  if (isReappear) {
    const reappearService = require("../reappear/reappear.service");
    for (const m of marksWithGrades) {
      // Recompute SGPA + CGPA now that the new reappear mark is in
      await reappearService._recomputeGpa(m.studentId, schoolId, semester.id);

      // Notify the student their reappear result is out
      const student = await prisma.student.findFirst({
        where: { id: m.studentId }, include: { user: { select: { id: true } } },
      });
      if (student?.user?.id) {
        await notify(
          student.user.id,
          "REAPPEAR_RESULT_PUBLISHED",
          `Your reappear result for ${subject.name} is published. New grade: ${m.grade}.`,
          `/results/session/${pub.sessionId}`
        );
      }
    }
  }

  return { submitted: marks.length, allSubmitted, isReappear };
}

// Publish fan-out (SGPA/CGPA recompute + notifications) now lives in
// src/jobs/results-publish.processor.js, run via the results-publish queue.

// ─── Getters ──────────────────────────────────────────────────────────────────

async function getPendingSubmissions(publicationId, schoolId, departmentId) {
  const pub = await repo.getPublicationById(publicationId, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");
  assertPublicationInDepartment(pub, departmentId);
  return repo.getPendingSubmissions(publicationId, schoolId);
}

async function getFailedStudents(publicationId, schoolId, departmentId) {
  // BUG FIX: this used to call repo.getFailedMarks(publicationId) directly,
  // completely ignoring schoolId/departmentId — any hod could read another
  // school's failed students' names/emails just by guessing a publicationId.
  // Fetching + verifying the publication first (same pattern getResultSummary
  // and getRoster already used) closes that gap.
  const pub = await repo.getPublicationById(publicationId, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");
  assertPublicationInDepartment(pub, departmentId);
  return repo.getFailedMarks(publicationId);
}

async function getSubmittableSubjects(facultyId, schoolId) {
  return repo.getSubmittableSubjects(facultyId, schoolId);
}

async function getFacultyMarks(publicationId, subjectId, facultyId, schoolId) {
  const marks = await repo.getFacultyMarksForSubject(publicationId, subjectId, facultyId, schoolId);
  if (marks === null) throw new AppError(403, "You are not assigned to this subject");
  return marks;
}

async function getStudentResults(studentId, sessionId) {
  const marks = await repo.getStudentResults(studentId, sessionId);
  return marks.map((m) => ({ ...m, isPassed: m.grade !== "F" }));
}

async function getStudentCgpa(studentId) {
  return repo.getAllCgpaRecords(studentId);
}

/**
 * getRoster — full student roster for a subject's mark-entry screen.
 * Verifies the faculty is assigned to this subject before returning anything,
 * same security check used in getFacultyMarks.
 */
async function getRoster(facultyId, schoolId, publicationId, subjectId) {
  const pub = await repo.getPublicationById(publicationId, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");

  // Same assignment check used in submitMarks — only the assigned faculty
  // (or HOD acting as faculty) can view the roster for this subject.
  const assignment = await prisma.facultyAssignment.findFirst({
    where: { schoolId, sessionId: pub.sessionId, facultyId, subjectId, batchYear: pub.batchYear, semesterNumber: pub.semesterNumber },
  });
  if (!assignment) throw new AppError(403, "You are not assigned to this subject for this session");

  return repo.getRosterForSubject(schoolId, pub.sessionId, pub.batchYear, pub.semesterNumber, publicationId, subjectId);
}

async function getResultSummary(publicationId, schoolId, departmentId) {
  const pub = await repo.getPublicationById(publicationId, schoolId);
  if (!pub) throw new AppError(404, "Publication not found");
  assertPublicationInDepartment(pub, departmentId);
  return repo.getResultSummary(publicationId);
}

module.exports = {
  createPublication,
  getPublications,
  getPublication,
  transitionStatus,
  submitMarks,
  getPendingSubmissions,
  getFailedStudents,
  getSubmittableSubjects,
  getFacultyMarks,
  getStudentResults,
  getStudentCgpa,
  getRoster,
  getResultSummary,
};