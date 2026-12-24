"use server";

import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { revalidatePath } from "next/cache";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import {
  actionError,
  actionSuccess,
  type ActionState,
} from "@/lib/action-state";
import { writeAudit } from "@/lib/audit";
import { requireRole } from "@/lib/auth";
import { assertSameOrigin } from "@/lib/csrf";
import { db } from "@/lib/db";
import { parseGoogleSheetUrl, reconcileSource } from "@/lib/google-forms";
import { normalizePhone } from "@/lib/integration";
import { hashPassword } from "@/lib/password";
import { log, safeErrorCode } from "@/lib/logger";

const id = z.string().uuid();
const requiredText = (max: number) => z.string().trim().min(1).max(max);
const optionalText = (max: number) =>
  z
    .string()
    .trim()
    .max(max)
    .transform((value) => value || null);
const money = z
  .string()
  .trim()
  .regex(/^\d{1,9}(?:\.\d{1,2})?$/)
  .transform((value) => new Prisma.Decimal(value));
const paymentCourse = z.union([id, z.literal("unassigned"), z.literal("")])
  .transform((value) => !value || value === "unassigned" ? null : value);
const paymentChangeSchema = z.object({
  enrollmentId: paymentCourse,
  entryId: id,
  studentId: id,
  amount: money,
  paidOn: z.string().date(),
});
const paymentReversalSchema = z.object({
  entryId: id,
  studentId: id,
});
const formValue = (formData: FormData, key: string) =>
  String(formData.get(key) ?? "");
const normalizeOptionalPhone = (value: string | null) => {
  if (!value) return null;
  if (value === "0000") return value;
  return normalizePhone(value);
};
const hasGuardianDetails = (value: {
  guardianFirstName: string | null;
  guardianLastName: string | null;
  guardianRelationship: string | null;
  guardianPhone: string | null;
}) => Object.values(value).some(Boolean);
const academySlug = (academy: "PRIMARY" | "MIDDLE" | "HIGH") =>
  ({ PRIMARY: "ilkokul", MIDDLE: "ortaokul", HIGH: "lise" })[academy];

const academicYearSchema = z
  .object({
    displayName: requiredText(50),
    startDate: z.string().date(),
    endDate: z.string().date(),
  })
  .refine((value) => value.startDate <= value.endDate, {
    message: "Bitiş tarihi başlangıçtan önce olamaz.",
  });

const teacherSchema = z.object({
  firstName: requiredText(100),
  lastName: requiredText(100),
  phone: optionalText(50),
  employmentType: z.enum(["INTERNAL", "EXTERNAL"]),
});

const courseSchema = z.object({
  name: requiredText(150),
  academicYearId: id,
  teacherId: id,
  studentFeeAmount: money,
  monthlySessionCount: z.coerce.number().int().min(1).max(31),
  teacherFeeAmount: money,
});

const manualPreRegistrationSchema = z.object({
  courseId: id,
  fullName: requiredText(200),
  phoneRaw: requiredText(50),
  birthDate: z
    .string()
    .trim()
    .refine((value) => !value || z.string().date().safeParse(value).success, {
      message: "Doğum tarihi geçerli değil.",
    })
    .transform((value) => value || null),
  district: optionalText(100),
});

const studentProfileSchema = z.object({
  studentId: id,
  firstName: requiredText(100),
  lastName: requiredText(100),
  phone: optionalText(50),
  birthDate: z
    .string()
    .trim()
    .refine((value) => !value || z.string().date().safeParse(value).success, {
      message: "Doğum tarihi geçerli değil.",
    })
    .transform((value) => value || null),
  district: optionalText(100),
  address: optionalText(500),
  classLevel: optionalText(100),
});

const academyEnrollmentSchema = z.object({
  academy: z.enum(["PRIMARY", "MIDDLE", "HIGH"]),
  firstName: requiredText(100),
  lastName: requiredText(100),
  studentPhone: optionalText(50),
  classLevel: optionalText(100),
  guardianFirstName: optionalText(100),
  guardianLastName: optionalText(100),
  guardianRelationship: optionalText(50),
  guardianPhone: optionalText(50),
  feeAmount: money,
});

const academyEnrollmentUpdateSchema = academyEnrollmentSchema.extend({
  enrollmentId: id,
  guardianId: id.optional(),
});
const academyEnrollmentRemovalSchema = z.object({ enrollmentId: id });
const studentEnrollmentDeactivationSchema = z.object({
  studentId: id,
  enrollmentIds: z.array(id).min(1).max(100),
  reason: requiredText(1000),
});

const automaticMonthlyChargeNote = "Aktif kesin kayıt ücretlerinden otomatik oluşturuldu.";
const inactivePaymentMonthlyChargeNote =
  "Pasif kesin kayıt için yalnızca ödeme kaydı oluşturuldu; aylık beklenene dahil edilmez.";

const academyPaymentSchema = z.object({
  enrollmentId: id,
  amount: money.refine((value) => value.greaterThan(0), {
    message: "Ödeme tutarı sıfırdan büyük olmalıdır.",
  }),
  paidOn: z.string().date(),
  note: optionalText(500),
});

const workshopSchema = z.object({
  title: requiredText(150),
  description: optionalText(500),
  eventDate: z.string().date(),
  defaultFeeAmount: money,
});
const workshopRemovalSchema = z.object({ workshopId: id });

const workshopRegistrationSchema = z.object({
  workshopId: id,
  participantName: requiredText(200),
  participantPhone: optionalText(50),
  expectedAmount: money,
});

const workshopPaymentSchema = z.object({
  registrationId: id,
  amount: money.refine((value) => value.greaterThan(0), {
    message: "Ödeme tutarı sıfırdan büyük olmalıdır.",
  }),
  paidOn: z.string().date(),
  note: optionalText(500),
});

async function secure<T>(
  roles: ("ADMIN" | "OPERATOR" | "VIEWER")[],
  operation: () => Promise<T>,
) {
  await assertSameOrigin();
  const user = await requireRole(roles);
  return { user, result: await operation() };
}

function invalid() {
  return actionError(
    "Girilen bilgiler geçerli değil veya izin verilen sınırları aşıyor.",
  );
}

async function failed(action: string, error: unknown, message?: string) {
  const requestId = (await headers()).get("x-request-id")?.slice(0, 100);
  log("error", "server_action_failed", {
    action,
    code: safeErrorCode(error),
    requestId,
  });
  return actionError(message);
}

async function syncAutomaticMonthlyChargesForStudent(
  tx: Prisma.TransactionClient,
  userId: string,
  studentId: string,
) {
  const [activeEnrollments, charges] = await Promise.all([
    tx.enrollment.findMany({
      where: { studentId, status: "ACTIVE" },
      select: { agreedFeeAmount: true, enrollmentDate: true },
    }),
    tx.studentMonthlyCharge.findMany({
      where: { studentId, note: automaticMonthlyChargeNote },
      include: {
        carryoverLines: {
          include: { enrollment: { select: { status: true } } },
        },
      },
    }),
  ]);
  let updated = 0;
  for (const charge of charges) {
    const nextBillingMonth = new Date(charge.billingMonth);
    nextBillingMonth.setUTCMonth(nextBillingMonth.getUTCMonth() + 1);
    const activeCourseTotal = activeEnrollments
      .filter((enrollment) => enrollment.enrollmentDate < nextBillingMonth)
      .reduce(
        (total, enrollment) => total.plus(enrollment.agreedFeeAmount),
        new Prisma.Decimal(0),
      );
    const activeCarryoverTotal = charge.carryoverLines.reduce(
      (total, line) =>
        line.enrollment.status === "ACTIVE" ? total.plus(line.amount) : total,
      new Prisma.Decimal(0),
    );
    const expectedAmount = activeCourseTotal.plus(activeCarryoverTotal);
    if (expectedAmount.equals(charge.expectedAmount)) continue;
    await tx.studentMonthlyCharge.update({
      where: { id: charge.id },
      data: { expectedAmount },
    });
    updated += 1;
  }
  if (updated) {
    await writeAudit(
      tx,
      userId,
      "STUDENT_MONTHLY_CHARGES_RECALCULATED",
      "Student",
      studentId,
      { updated, basis: "active-enrollments-from-registration-month-and-active-carryover-only" },
    );
  }
  return updated;
}

export async function createAcademyEnrollment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = academyEnrollmentSchema.safeParse({
    academy: formValue(formData, "academy"),
    firstName: formValue(formData, "firstName"),
    lastName: formValue(formData, "lastName"),
    studentPhone: formValue(formData, "studentPhone"),
    classLevel: formValue(formData, "classLevel"),
    guardianFirstName: formValue(formData, "guardianFirstName"),
    guardianLastName: formValue(formData, "guardianLastName"),
    guardianRelationship: formValue(formData, "guardianRelationship"),
    guardianPhone: formValue(formData, "guardianPhone"),
    feeAmount: formValue(formData, "feeAmount"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);

  const guardianPhone = normalizeOptionalPhone(parsed.data.guardianPhone);
  const studentPhone = parsed.data.studentPhone
    ? normalizeOptionalPhone(parsed.data.studentPhone)
    : null;
  if ((parsed.data.guardianPhone && !guardianPhone) || (parsed.data.studentPhone && !studentPhone))
    return actionError("Geçerli bir Türkiye telefon numarası girin.");

  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    await db.$transaction(async (tx) => {
      const student = await tx.student.create({
        data: {
          firstName: parsed.data.firstName,
          lastName: parsed.data.lastName,
          phone: studentPhone,
          classLevel: parsed.data.classLevel,
        },
      });
      if (hasGuardianDetails(parsed.data)) {
        await tx.guardian.create({
          data: {
            studentId: student.id,
            firstName: parsed.data.guardianFirstName ?? "Bilinmiyor",
            lastName: parsed.data.guardianLastName ?? "Bilinmiyor",
            relationship: parsed.data.guardianRelationship ?? "Belirsiz",
            phone: guardianPhone ?? "0000",
          },
        });
      }
      const enrollment = await tx.academyEnrollment.create({
        data: {
          studentId: student.id,
          academy: parsed.data.academy,
          feeAmount: parsed.data.feeAmount,
        },
      });
      await writeAudit(tx, user.id, "ACADEMY_ENROLLMENT_CREATED", "AcademyEnrollment", enrollment.id, {
        academy: enrollment.academy,
        studentId: student.id,
        feeAmount: enrollment.feeAmount.toString(),
      });
    });
    revalidatePath("/akademiler");
    revalidatePath(`/akademiler/${academySlug(parsed.data.academy)}`);
    revalidatePath("/ogrenciler");
    return actionSuccess("Öğrenci ve veli kaydı akademiye eklendi.");
  } catch (error) {
    return failed("createAcademyEnrollment", error, "Akademi kaydı oluşturulamadı.");
  }
}

export async function updateAcademyEnrollment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = academyEnrollmentUpdateSchema.safeParse({
    enrollmentId: formValue(formData, "enrollmentId"),
    academy: formValue(formData, "academy"),
    firstName: formValue(formData, "firstName"),
    lastName: formValue(formData, "lastName"),
    studentPhone: formValue(formData, "studentPhone"),
    classLevel: formValue(formData, "classLevel"),
    guardianId: formValue(formData, "guardianId") || undefined,
    guardianFirstName: formValue(formData, "guardianFirstName"),
    guardianLastName: formValue(formData, "guardianLastName"),
    guardianRelationship: formValue(formData, "guardianRelationship"),
    guardianPhone: formValue(formData, "guardianPhone"),
    feeAmount: formValue(formData, "feeAmount"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);

  const guardianPhone = normalizeOptionalPhone(parsed.data.guardianPhone);
  const studentPhone = parsed.data.studentPhone
    ? normalizeOptionalPhone(parsed.data.studentPhone)
    : null;
  if ((parsed.data.guardianPhone && !guardianPhone) || (parsed.data.studentPhone && !studentPhone))
    return actionError("Geçerli bir Türkiye telefon numarası girin.");

  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const updatedEnrollment = await db.$transaction(async (tx) => {
      const enrollment = await tx.academyEnrollment.findUniqueOrThrow({
        where: { id: parsed.data.enrollmentId },
        include: { student: { include: { guardians: true } } },
      });
      if (enrollment.academy !== parsed.data.academy)
        throw new Error("Akademi kaydı eşleşmiyor.");

      const guardian = parsed.data.guardianId
        ? enrollment.student.guardians.find(
            (item) => item.id === parsed.data.guardianId,
          )
        : enrollment.student.guardians[0];

      await tx.student.update({
        where: { id: enrollment.studentId },
        data: {
          firstName: parsed.data.firstName,
          lastName: parsed.data.lastName,
          phone: studentPhone,
          classLevel: parsed.data.classLevel,
        },
      });
      if (guardian) {
        await tx.guardian.update({
          where: { id: guardian.id },
          data: {
            firstName: parsed.data.guardianFirstName ?? guardian.firstName,
            lastName: parsed.data.guardianLastName ?? guardian.lastName,
            relationship: parsed.data.guardianRelationship ?? guardian.relationship,
            phone: guardianPhone ?? guardian.phone,
          },
        });
      } else if (hasGuardianDetails(parsed.data)) {
        await tx.guardian.create({
          data: {
            studentId: enrollment.studentId,
            firstName: parsed.data.guardianFirstName ?? "Bilinmiyor",
            lastName: parsed.data.guardianLastName ?? "Bilinmiyor",
            relationship: parsed.data.guardianRelationship ?? "Belirsiz",
            phone: guardianPhone ?? "0000",
          },
        });
      }
      await tx.academyEnrollment.update({
        where: { id: enrollment.id },
        data: { feeAmount: parsed.data.feeAmount },
      });
      await writeAudit(
        tx,
        user.id,
        "ACADEMY_ENROLLMENT_UPDATED",
        "AcademyEnrollment",
        enrollment.id,
        { academy: enrollment.academy, studentId: enrollment.studentId },
      );
      return enrollment;
    });
    revalidatePath("/akademiler");
    revalidatePath(`/akademiler/${academySlug(parsed.data.academy)}`);
    revalidatePath(`/ogrenciler/${updatedEnrollment.studentId}`);
    revalidatePath("/ogrenciler");
    return actionSuccess("Akademi öğrenci kaydı güncellendi.");
  } catch (error) {
    return failed("updateAcademyEnrollment", error, "Akademi kaydı güncellenemedi.");
  }
}

export async function deactivateAcademyEnrollment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = academyEnrollmentRemovalSchema.safeParse({
    enrollmentId: formValue(formData, "enrollmentId"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const enrollment = await db.$transaction(async (tx) => {
      const existing = await tx.academyEnrollment.findUniqueOrThrow({
        where: { id: parsed.data.enrollmentId },
      });
      if (!existing.isActive) throw new Error("ACADEMY_ENROLLMENT_INACTIVE");
      const updated = await tx.academyEnrollment.update({
        where: { id: existing.id },
        data: { isActive: false },
      });
      await writeAudit(
        tx,
        user.id,
        "ACADEMY_ENROLLMENT_DEACTIVATED",
        "AcademyEnrollment",
        updated.id,
        { academy: updated.academy, studentId: updated.studentId },
      );
      return updated;
    });
    revalidatePath("/akademiler");
    revalidatePath(`/akademiler/${academySlug(enrollment.academy)}`);
    revalidatePath(`/ogrenciler/${enrollment.studentId}`);
    revalidatePath("/ogrenciler");
    return actionSuccess("Öğrenci akademi listesinden kaldırıldı. Öğrenci ve tahsilat geçmişi korundu.");
  } catch (error) {
    return failed(
      "deactivateAcademyEnrollment",
      error,
      "Akademi kaydı kaldırılamadı.",
    );
  }
}

export async function recordAcademyPayment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = academyPaymentSchema.safeParse({
    enrollmentId: formValue(formData, "enrollmentId"),
    amount: formValue(formData, "amount"),
    paidOn: formValue(formData, "paidOn"),
    note: formValue(formData, "note"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const academy = await db.$transaction(async (tx) => {
      const enrollment = await tx.academyEnrollment.findUniqueOrThrow({
        where: { id: parsed.data.enrollmentId },
      });
      const payment = await tx.academyPayment.create({
        data: {
          academyEnrollmentId: enrollment.id,
          amount: parsed.data.amount,
          paidOn: new Date(parsed.data.paidOn),
          note: parsed.data.note,
          createdByUserId: user.id,
        },
      });
      await writeAudit(tx, user.id, "ACADEMY_PAYMENT_RECORDED", "AcademyPayment", payment.id, {
        academyEnrollmentId: enrollment.id,
        amount: payment.amount.toString(),
      });
      return enrollment.academy;
    });
    revalidatePath("/akademiler");
    revalidatePath(`/akademiler/${academySlug(academy)}`);
    revalidatePath("/gelirler");
    return actionSuccess("Akademi ödemesi kaydedildi.");
  } catch (error) {
    return failed("recordAcademyPayment", error, "Ödeme kaydedilemedi.");
  }
}

export async function createWorkshop(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = workshopSchema.safeParse({
    title: formValue(formData, "title"),
    description: formValue(formData, "description"),
    eventDate: formValue(formData, "eventDate"),
    defaultFeeAmount: formValue(formData, "defaultFeeAmount"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const workshop = await db.$transaction(async (tx) => {
      const created = await tx.workshop.create({
        data: { ...parsed.data, eventDate: new Date(parsed.data.eventDate), createdByUserId: user.id },
      });
      await writeAudit(tx, user.id, "WORKSHOP_CREATED", "Workshop", created.id, {
        title: created.title,
        defaultFeeAmount: created.defaultFeeAmount.toString(),
      });
      return created;
    });
    revalidatePath("/atolyeler");
    redirect(`/atolyeler/${workshop.id}`);
  } catch (error) {
    return failed("createWorkshop", error, "Atölye oluşturulamadı.");
  }
}

export async function deleteWorkshop(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = workshopRemovalSchema.safeParse({
    workshopId: formValue(formData, "workshopId"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    await db.$transaction(async (tx) => {
      const workshop = await tx.workshop.findUniqueOrThrow({
        where: { id: parsed.data.workshopId },
        include: { _count: { select: { registrations: true } } },
      });
      if (workshop._count.registrations > 0)
        throw new Error("WORKSHOP_HAS_REGISTRATIONS");
      await tx.workshop.delete({ where: { id: workshop.id } });
      await writeAudit(tx, user.id, "WORKSHOP_DELETED", "Workshop", workshop.id, {
        title: workshop.title,
      });
    });
    revalidatePath("/atolyeler");
    return actionSuccess("Atölye silindi.");
  } catch (error) {
    return failed(
      "deleteWorkshop",
      error,
      "Katılımcısı veya ödeme geçmişi bulunan atölye silinemez.",
    );
  }
}

export async function addWorkshopParticipant(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = workshopRegistrationSchema.safeParse({
    workshopId: formValue(formData, "workshopId"),
    participantName: formValue(formData, "participantName"),
    participantPhone: formValue(formData, "participantPhone"),
    expectedAmount: formValue(formData, "expectedAmount"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  const phone = normalizeOptionalPhone(parsed.data.participantPhone);
  if (parsed.data.participantPhone && !phone)
    return actionError("Geçerli bir Türkiye telefon numarası girin.");
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    await db.$transaction(async (tx) => {
      const registration = await tx.workshopRegistration.create({
        data: { ...parsed.data, participantPhone: phone },
      });
      await writeAudit(tx, user.id, "WORKSHOP_PARTICIPANT_ADDED", "WorkshopRegistration", registration.id, {
        workshopId: registration.workshopId,
        participantName: registration.participantName,
      });
    });
    revalidatePath(`/atolyeler/${parsed.data.workshopId}`);
    revalidatePath("/atolyeler");
    return actionSuccess("Katılımcı eklendi.");
  } catch (error) {
    return failed("addWorkshopParticipant", error, "Katılımcı eklenemedi.");
  }
}

export async function recordWorkshopPayment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = workshopPaymentSchema.safeParse({
    registrationId: formValue(formData, "registrationId"),
    amount: formValue(formData, "amount"),
    paidOn: formValue(formData, "paidOn"),
    note: formValue(formData, "note"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const workshopId = await db.$transaction(async (tx) => {
      const registration = await tx.workshopRegistration.findFirstOrThrow({
        where: { id: parsed.data.registrationId, status: "ACTIVE" },
      });
      const payment = await tx.workshopPayment.create({
        data: { workshopRegistrationId: parsed.data.registrationId, amount: parsed.data.amount, note: parsed.data.note, paidOn: new Date(parsed.data.paidOn), createdByUserId: user.id },
      });
      await writeAudit(tx, user.id, "WORKSHOP_PAYMENT_RECORDED", "WorkshopPayment", payment.id, {
        workshopId: registration.workshopId,
        registrationId: registration.id,
        amount: payment.amount.toString(),
      });
      return registration.workshopId;
    });
    revalidatePath(`/atolyeler/${workshopId}`);
    revalidatePath("/atolyeler");
    revalidatePath("/gelirler");
    return actionSuccess("Atölye ödemesi kaydedildi.");
  } catch (error) {
    return failed("recordWorkshopPayment", error, "Ödeme kaydedilemedi.");
  }
}

export async function createAcademicYear(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = academicYearSchema.safeParse({
    displayName: formValue(formData, "displayName"),
    startDate: formValue(formData, "startDate"),
    endDate: formValue(formData, "endDate"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    await db.$transaction(async (tx) => {
      const year = await tx.academicYear.create({
        data: {
          displayName: parsed.data.displayName,
          startDate: new Date(parsed.data.startDate),
          endDate: new Date(parsed.data.endDate),
          status: "ACTIVE",
        },
      });
      await writeAudit(
        tx,
        user.id,
        "ACADEMIC_YEAR_CREATED",
        "AcademicYear",
        year.id,
      );
    });
    revalidatePath("/akademik-yillar");
    return actionSuccess("Akademik yıl oluşturuldu.");
  } catch (error) {
    return failed("createAcademicYear", error);
  }
}

export async function createTeacher(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = teacherSchema.safeParse({
    firstName: formValue(formData, "firstName"),
    lastName: formValue(formData, "lastName"),
    phone: formValue(formData, "phone"),
    employmentType: formValue(formData, "employmentType"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    await db.$transaction(async (tx) => {
      const teacher = await tx.teacher.create({ data: parsed.data });
      await writeAudit(tx, user.id, "TEACHER_CREATED", "Teacher", teacher.id);
    });
    revalidatePath("/ogretmenler");
    return actionSuccess("Öğretmen oluşturuldu.");
  } catch (error) {
    return failed("createTeacher", error);
  }
}

export async function createCourse(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = courseSchema.safeParse({
    name: formValue(formData, "name"),
    academicYearId: formValue(formData, "academicYearId"),
    teacherId: formValue(formData, "teacherId"),
    studentFeeAmount: formValue(formData, "studentFeeAmount"),
    monthlySessionCount: formValue(formData, "monthlySessionCount"),
    teacherFeeAmount: formValue(formData, "teacherFeeAmount"),
  });
  if (!parsed.success) return invalid();
  let courseId: string;
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    courseId = await db.$transaction(async (tx) => {
      const course = await tx.course.create({ data: parsed.data });
      await writeAudit(tx, user.id, "COURSE_CREATED", "Course", course.id);
      return course.id;
    });
  } catch (error) {
    return failed("createCourse", error);
  }
  redirect(`/dersler/${courseId}`);
}

export async function updateCourse(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const requestedId = id.safeParse(formValue(formData, "id"));
  const current = requestedId.success
    ? await db.course.findUnique({
        where: { id: requestedId.data },
        select: { monthlySessionCount: true },
      })
    : null;
  const parsed = courseSchema.extend({ id }).safeParse({
    id: formValue(formData, "id"),
    name: formValue(formData, "name"),
    academicYearId: formValue(formData, "academicYearId"),
    teacherId: formValue(formData, "teacherId"),
    studentFeeAmount: formValue(formData, "studentFeeAmount"),
    monthlySessionCount:
      formValue(formData, "monthlySessionCount") ||
      String(current?.monthlySessionCount ?? ""),
    teacherFeeAmount: formValue(formData, "teacherFeeAmount"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const { id: courseId, ...data } = parsed.data;
    await db.$transaction(async (tx) => {
      await tx.course.update({ where: { id: courseId }, data });
      await writeAudit(tx, user.id, "COURSE_UPDATED", "Course", courseId);
    });
    revalidatePath(`/dersler/${courseId}`);
    revalidatePath("/dersler");
    return actionSuccess("Ders bilgileri güncellendi.");
  } catch (error) {
    return failed("updateCourse", error);
  }
}

const sourceSchema = z.object({
  courseId: id,
  spreadsheetUrl: z.string().trim().url().max(500),
  accessMode: z.enum(["PUBLIC_CSV", "WEBHOOK_ONLY"]),
});

export async function attachGoogleSource(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsedInput = sourceSchema.safeParse({
    courseId: formValue(formData, "courseId"),
    spreadsheetUrl: formValue(formData, "spreadsheetUrl"),
    accessMode: formValue(formData, "accessMode") || "PUBLIC_CSV",
  });
  if (!parsedInput.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const parsed = parseGoogleSheetUrl(parsedInput.data.spreadsheetUrl);
    const existing = await db.externalRegistrationSource.findUnique({
      where: {
        provider_spreadsheetId_sheetGid: {
          provider: "GOOGLE_FORMS_SHEET",
          spreadsheetId: parsed.spreadsheetId,
          sheetGid: parsed.sheetGid,
        },
      },
    });
    if (existing && existing.courseId !== parsedInput.data.courseId)
      return actionError("Bu Sheet başka bir derse bağlı.");
    const source = existing
      ? await db.externalRegistrationSource.update({
          where: { id: existing.id },
          data: {
            spreadsheetUrl: parsed.canonicalUrl,
            sheetName: "Form Yanıtları 1",
            accessMode: parsedInput.data.accessMode,
            status: "PAUSED",
            lastErrorCode: null,
            nextRetryAt: null,
          },
        })
      : await db.externalRegistrationSource.create({
          data: {
            courseId: parsedInput.data.courseId,
            spreadsheetId: parsed.spreadsheetId,
            spreadsheetUrl: parsed.canonicalUrl,
            sheetGid: parsed.sheetGid,
            sheetName: "Form Yanıtları 1",
            accessMode: parsedInput.data.accessMode,
            status: "PAUSED",
            secretReference: "GOOGLE_FORMS_WEBHOOK_SECRET",
            createdByUserId: user.id,
          },
        });
    if (source.accessMode === "PUBLIC_CSV")
      await reconcileSource(source.id, {
        allowInactive: true,
        forceFull: true,
      });
    await db.$transaction(async (tx) => {
      await tx.externalRegistrationSource.updateMany({
        where: {
          courseId: source.courseId,
          status: "ACTIVE",
          id: { not: source.id },
        },
        data: { status: "ARCHIVED", nextRetryAt: null },
      });
      await tx.externalRegistrationSource.update({
        where: { id: source.id },
        data: { status: "ACTIVE", nextRetryAt: null },
      });
      await writeAudit(
        tx,
        user.id,
        "REGISTRATION_SOURCE_ATTACHED",
        "ExternalRegistrationSource",
        source.id,
        { accessMode: source.accessMode },
      );
    });
    revalidatePath(`/dersler/${source.courseId}`);
    return actionSuccess(
      source.accessMode === "WEBHOOK_ONLY"
        ? "Özel Sheet webhook kaynağı etkinleştirildi."
        : "Kaynak doğrulandı ve ilk senkron tamamlandı.",
    );
  } catch (error) {
    return failed(
      "attachGoogleSource",
      error,
      "Kaynak doğrulanamadı. Bağlantı, erişim modu ve mevcut kaynakları kontrol edin.",
    );
  }
}

export async function reconcileGoogleSource(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = id.safeParse(formValue(formData, "sourceId"));
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const source = await db.externalRegistrationSource.findUniqueOrThrow({
      where: { id: parsed.data },
    });
    if (source.accessMode === "WEBHOOK_ONLY")
      return actionError("Webhook-only kaynak CSV üzerinden uzlaştırılamaz.");
    const result = await reconcileSource(source.id, {
      allowInactive: true,
      forceFull: true,
    });
    await writeAudit(
      db,
      user.id,
      "REGISTRATION_SOURCE_RECONCILED",
      "ExternalRegistrationSource",
      source.id,
      { processed: result.processed },
    );
    revalidatePath(`/dersler/${source.courseId}`);
    return actionSuccess(`${result.processed} satır işlendi.`);
  } catch (error) {
    return failed(
      "reconcileGoogleSource",
      error,
      "Uzlaştırma başarısız oldu; kaynak kontrollü yeniden deneme kuyruğuna alındı.",
    );
  }
}

export async function createManualPreRegistration(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = manualPreRegistrationSchema.safeParse({
    courseId: formValue(formData, "courseId"),
    fullName: formValue(formData, "fullName"),
    phoneRaw: formValue(formData, "phoneRaw"),
    birthDate: formValue(formData, "birthDate"),
    district: formValue(formData, "district"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  const phoneNormalized = normalizePhone(parsed.data.phoneRaw);
  if (!phoneNormalized)
    return actionError("Geçerli bir Türkiye telefon numarası girin.");
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    await db.$transaction(async (tx) => {
      const course = await tx.course.findFirst({
        where: { id: parsed.data.courseId, status: "ACTIVE" },
      });
      if (!course) throw new Error("ACTIVE_COURSE_NOT_FOUND");
      const duplicate = await tx.preRegistration.findFirst({
        where: {
          courseId: course.id,
          fullName: { equals: parsed.data.fullName, mode: "insensitive" },
          phoneNormalized,
        },
      });
      if (duplicate) throw new Error("MANUAL_PRE_REGISTRATION_DUPLICATE");
      const spreadsheetId = `manual:${course.id}`;
      const source = await tx.externalRegistrationSource.upsert({
        where: {
          provider_spreadsheetId_sheetGid: {
            provider: "MANUAL",
            spreadsheetId,
            sheetGid: "0",
          },
        },
        update: {},
        create: {
          courseId: course.id,
          provider: "MANUAL",
          spreadsheetId,
          spreadsheetUrl: `manual://courses/${course.id}`,
          sheetGid: "0",
          sheetName: "Manuel kayıtlar",
          accessMode: "WEBHOOK_ONLY",
          status: "PAUSED",
          createdByUserId: user.id,
        },
      });
      const registration = await tx.preRegistration.create({
        data: {
          externalSourceId: source.id,
          courseId: course.id,
          sourceRecordId: `MANUAL:${randomUUID()}`,
          sourceCourseLabel: "Manuel kayıt",
          fullName: parsed.data.fullName,
          phoneRaw: parsed.data.phoneRaw,
          phoneNormalized,
          birthDate: parsed.data.birthDate
            ? new Date(parsed.data.birthDate)
            : null,
          district: parsed.data.district,
          assignedOperatorId: user.id,
          validationErrors: Prisma.JsonNull,
        },
      });
      await tx.preRegistrationActivity.create({
        data: {
          preRegistrationId: registration.id,
          actorUserId: user.id,
          activityType: "NOTE",
          note: "Manuel ön kayıt oluşturuldu.",
        },
      });
      await writeAudit(
        tx,
        user.id,
        "MANUAL_PRE_REGISTRATION_CREATED",
        "PreRegistration",
        registration.id,
        { courseId: course.id },
      );
    });
    revalidatePath("/on-kayitlar");
    return actionSuccess("Manuel ön kayıt oluşturuldu.");
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "MANUAL_PRE_REGISTRATION_DUPLICATE"
    )
      return actionError(
        "Bu ders için aynı ad ve telefonla bir ön kayıt zaten var.",
      );
    return failed(
      "createManualPreRegistration",
      error,
      "Manuel ön kayıt oluşturulamadı.",
    );
  }
}

const mutableStatuses = z.enum([
  "NEW",
  "IN_REVIEW",
  "CONTACTED",
  "APPROVED",
  "REJECTED",
]);

export async function changePreRegistrationStatus(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z.object({ id, status: mutableStatuses }).safeParse({
    id: formValue(formData, "id"),
    status: formValue(formData, "status"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    await db.$transaction(async (tx) => {
      const current = await tx.preRegistration.findUniqueOrThrow({
        where: { id: parsed.data.id },
      });
      if (current.status === "CONVERTED")
        throw new Error("CONVERTED_IMMUTABLE");
      await tx.preRegistration.update({
        where: { id: current.id },
        data: {
          status: parsed.data.status,
          assignedOperatorId: current.assignedOperatorId ?? user.id,
        },
      });
      await tx.preRegistrationActivity.create({
        data: {
          preRegistrationId: current.id,
          actorUserId: user.id,
          activityType: "STATUS_CHANGE",
          fromStatus: current.status,
          toStatus: parsed.data.status,
        },
      });
      await writeAudit(
        tx,
        user.id,
        "PRE_REGISTRATION_STATUS_CHANGED",
        "PreRegistration",
        current.id,
        { from: current.status, to: parsed.data.status },
      );
    });
    revalidatePath("/on-kayitlar");
    return actionSuccess("Durum güncellendi.");
  } catch (error) {
    return failed("changePreRegistrationStatus", error);
  }
}

export async function addPreRegistrationNote(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z.object({ id, note: requiredText(2000) }).safeParse({
    id: formValue(formData, "id"),
    note: formValue(formData, "note"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    await db.$transaction(async (tx) => {
      await tx.preRegistrationActivity.create({
        data: {
          preRegistrationId: parsed.data.id,
          actorUserId: user.id,
          activityType: "NOTE",
          note: parsed.data.note,
        },
      });
      await writeAudit(
        tx,
        user.id,
        "PRE_REGISTRATION_NOTE_ADDED",
        "PreRegistration",
        parsed.data.id,
      );
    });
    revalidatePath("/on-kayitlar");
    return actionSuccess("Not eklendi.");
  } catch (error) {
    return failed("addPreRegistrationNote", error);
  }
}

async function convertOnce(registrationId: string, userId: string) {
  return db.$transaction(
    async (tx) => {
      const registration = await tx.preRegistration.findUniqueOrThrow({
        where: { id: registrationId },
        include: { conversion: true, course: true },
      });
      if (registration.conversion) return;
      if (registration.status !== "APPROVED") throw new Error("NOT_APPROVED");
      const pieces = registration.fullName.trim().split(/\s+/);
      const lastName = pieces.length > 1 ? pieces.pop()! : "—";
      const firstName = pieces.join(" ") || registration.fullName;
      const existing = registration.phoneNormalized
        ? await tx.student.findFirst({
            where: { phone: registration.phoneNormalized },
          })
        : null;
      const student =
        existing ??
        (await tx.student.create({
          data: {
            firstName,
            lastName,
            phone: registration.phoneNormalized ?? registration.phoneRaw,
            birthDate: registration.birthDate,
            district: registration.district,
          },
        }));
      const enrollment = await tx.enrollment.upsert({
        where: {
          studentId_courseId: {
            studentId: student.id,
            courseId: registration.courseId,
          },
        },
        update: { status: "ACTIVE" },
        create: {
          studentId: student.id,
          courseId: registration.courseId,
          agreedFeeAmount: registration.course.studentFeeAmount,
          monthlySessionCount: registration.course.monthlySessionCount,
        },
      });
      await tx.preRegistrationConversion.create({
        data: {
          preRegistrationId: registrationId,
          studentId: student.id,
          enrollmentId: enrollment.id,
          convertedByUserId: userId,
        },
      });
      await tx.preRegistration.update({
        where: { id: registrationId },
        data: { status: "CONVERTED", assignedOperatorId: userId },
      });
      await tx.preRegistrationActivity.create({
        data: {
          preRegistrationId: registrationId,
          actorUserId: userId,
          activityType: "CONVERSION",
          fromStatus: registration.status,
          toStatus: "CONVERTED",
          note: `Öğrenci kaydı: ${student.id}`,
        },
      });
      await writeAudit(
        tx,
        userId,
        "PRE_REGISTRATION_CONVERTED",
        "PreRegistration",
        registrationId,
        { studentId: student.id, enrollmentId: enrollment.id },
      );
    },
    { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
  );
}

export async function convertPreRegistration(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = id.safeParse(formValue(formData, "id"));
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        await convertOnce(parsed.data, user.id);
        break;
      } catch (error) {
        const conflict =
          error instanceof Prisma.PrismaClientKnownRequestError &&
          (error.code === "P2034" || error.code === "P2002");
        if (!conflict || attempt === 3) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 75));
      }
    }
    revalidatePath("/on-kayitlar");
    revalidatePath("/ogrenciler");
    return actionSuccess("Ön kayıt öğrenci kaydına dönüştürüldü.");
  } catch (error) {
    return failed(
      "convertPreRegistration",
      error,
      "Dönüşüm tamamlanamadı. Kayıt durumunu kontrol edip yeniden deneyin.",
    );
  }
}

export async function updateEnrollmentFee(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z.object({ enrollmentId: id, amount: money }).safeParse({
    enrollmentId: formValue(formData, "enrollmentId"),
    amount: formValue(formData, "amount").replace(",", "."),
  });
  if (!parsed.success) return invalid();

  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const { enrollmentId, amount } = parsed.data;
    const result = await db.$transaction(async (tx) => {
      const enrollment = await tx.enrollment.findUnique({
        where: { id: enrollmentId },
        select: {
          status: true,
          studentId: true,
          agreedFeeAmount: true,
          course: { select: { studentFeeAmount: true } },
        },
      });
      if (enrollment?.status !== "ACTIVE") return null;
      if (amount.gt(enrollment.course.studentFeeAmount)) return "ABOVE_STANDARD";
      if (!amount.eq(enrollment.agreedFeeAmount)) {
        await tx.enrollment.update({
          where: { id: enrollmentId, status: "ACTIVE", agreedFeeAmount: enrollment.agreedFeeAmount },
          data: { agreedFeeAmount: amount },
        });
        await syncAutomaticMonthlyChargesForStudent(tx, user.id, enrollment.studentId);
        await writeAudit(tx, user.id, "ENROLLMENT_FEE_UPDATED", "Enrollment", enrollmentId, {
          previousAmount: enrollment.agreedFeeAmount.toFixed(2),
          amount: amount.toFixed(2),
        });
      }
      return { studentId: enrollment.studentId };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    if (!result) return actionError("Yalnızca aktif ders kayıtlarının ücreti güncellenebilir.");
    if (result === "ABOVE_STANDARD") return actionError("İndirimli ücret standart ders ücretini aşamaz.");

    revalidatePath(`/ogrenciler/${result.studentId}`);
    revalidatePath("/tahsilatlar");
    revalidatePath("/gelirler");
    return actionSuccess("Aylık ders ücreti güncellendi.");
  } catch (error) {
    return failed("updateEnrollmentFee", error, "Ücret güncellenemedi. Sayfayı yenileyip tekrar deneyin.");
  }
}

export async function cancelConvertedPreRegistration(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z.object({ id, reason: requiredText(1000) }).safeParse({
    id: formValue(formData, "id"),
    reason: formValue(formData, "reason"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const result = await db.$transaction(async (tx) => {
      const registration = await tx.preRegistration.findUniqueOrThrow({
        where: { id: parsed.data.id },
        include: { conversion: { include: { enrollment: true } } },
      });
      if (
        registration.status !== "CONVERTED" ||
        !registration.conversion?.enrollment
      ) {
        throw new Error("CONVERSION_NOT_ACTIVE");
      }
      const enrollment = registration.conversion.enrollment;
      if (enrollment.status !== "ACTIVE") {
        throw new Error("ENROLLMENT_NOT_ACTIVE");
      }
      await tx.enrollment.update({
        where: { id: enrollment.id },
        data: { status: "CANCELLED" },
      });
      await tx.preRegistration.update({
        where: { id: registration.id },
        data: { status: "CANCELLED", assignedOperatorId: user.id },
      });
      await tx.preRegistrationActivity.create({
        data: {
          preRegistrationId: registration.id,
          actorUserId: user.id,
          activityType: "STATUS_CHANGE",
          fromStatus: "CONVERTED",
          toStatus: "CANCELLED",
          note: parsed.data.reason,
        },
      });
      await writeAudit(
        tx,
        user.id,
        "CONVERTED_PRE_REGISTRATION_CANCELLED",
        "PreRegistration",
        registration.id,
        {
          studentId: registration.conversion.studentId,
          enrollmentId: enrollment.id,
          reason: parsed.data.reason,
        },
      );
      return {
        studentId: registration.conversion.studentId,
        courseId: enrollment.courseId,
      };
    });
    revalidatePath("/on-kayitlar");
    revalidatePath("/ogrenciler");
    revalidatePath(`/ogrenciler/${result.studentId}`);
    revalidatePath(`/dersler/${result.courseId}`);
    return actionSuccess("Kesin kayıt iptal edildi; ders kaydı pasife alındı.");
  } catch (error) {
    return failed(
      "cancelConvertedPreRegistration",
      error,
      "Kesin kayıt iptal edilemedi. Kayıt durumunu kontrol edin.",
    );
  }
}

export async function deactivateStudentEnrollments(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = studentEnrollmentDeactivationSchema.safeParse({
    studentId: formValue(formData, "studentId"),
    enrollmentIds: formData.getAll("enrollmentIds").map(String),
    reason: formValue(formData, "reason"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const result = await db.$transaction(async (tx) => {
      const enrollments = await tx.enrollment.findMany({
        where: {
          studentId: parsed.data.studentId,
          id: { in: parsed.data.enrollmentIds },
          status: "ACTIVE",
        },
        select: { id: true, courseId: true },
      });
      if (enrollments.length !== new Set(parsed.data.enrollmentIds).size) {
        throw new Error("ENROLLMENT_NOT_ACTIVE");
      }
      await tx.enrollment.updateMany({
        where: { id: { in: enrollments.map((enrollment) => enrollment.id) } },
        data: { status: "CANCELLED" },
      });
      await Promise.all(
        enrollments.map((enrollment) =>
          writeAudit(tx, user.id, "ENROLLMENT_CANCELLED", "Enrollment", enrollment.id, {
            studentId: parsed.data.studentId,
            courseId: enrollment.courseId,
            reason: parsed.data.reason,
            source: "student-profile-enrollment-deactivation",
          }),
        ),
      );
      await syncAutomaticMonthlyChargesForStudent(
        tx,
        user.id,
        parsed.data.studentId,
      );
      return enrollments;
    });
    revalidatePath("/ogrenciler");
    revalidatePath(`/ogrenciler/${parsed.data.studentId}`);
    revalidatePath("/tahsilatlar");
    for (const enrollment of result) {
      revalidatePath(`/dersler/${enrollment.courseId}`);
      revalidatePath(`/dersler/${enrollment.courseId}/ogrenciler`);
    }
    return actionSuccess(
      result.length === 1
        ? "Ders kaydı pasife alındı. Tahsilat ve yoklama geçmişi korundu."
        : `${result.length} ders kaydı pasife alındı. Tahsilat ve yoklama geçmişi korundu.`,
    );
  } catch (error) {
    return failed(
      "deactivateStudentEnrollments",
      error,
      "Ders kayıtları pasife alınamadı. Durumu kontrol edip tekrar deneyin.",
    );
  }
}

const sessionSchema = z.object({
  courseId: id,
  sessionDate: z.string().date(),
});
const sessionIdSchema = z.object({ sessionId: id });
const attendanceSchema = z.object({
  sessionId: id,
  enrollmentIds: z.array(id).max(1000),
});
const billingMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const paymentSchema = z.object({
  enrollmentId: paymentCourse,
  studentId: id,
  paymentRequestId: id,
  amount: money,
  month: billingMonth,
  paidOn: z.string().date(),
  note: optionalText(500),
  applyToCarryover: z.enum(["on", ""]).transform((value) => value === "on"),
});
const monthlyChargeSchema = z.object({
  studentId: id,
  month: billingMonth,
  expectedAmount: money,
  note: optionalText(500),
});
const bulkMonthlyChargeSchema = z.object({
  month: billingMonth,
});
const carryoverChargeSchema = z.object({
  month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
});

export async function saveBulkAttendance(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = attendanceSchema.safeParse({
    sessionId: formValue(formData, "sessionId"),
    enrollmentIds: formData.getAll("presentEnrollmentId").map(String),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const courseId = await db.$transaction(async (tx) => {
      const session = await tx.lessonSession.findUniqueOrThrow({
        where: { id: parsed.data.sessionId },
      });
      const enrollments = await tx.enrollment.findMany({
        where: { courseId: session.courseId, status: "ACTIVE" },
        select: { id: true },
      });
      const activeIds = new Set(enrollments.map((enrollment) => enrollment.id));
      if (
        parsed.data.enrollmentIds.some(
          (enrollmentId) => !activeIds.has(enrollmentId),
        )
      )
        throw new Error("ATTENDANCE_ENROLLMENT_INVALID");
      await Promise.all(
        enrollments.map((enrollment) =>
          tx.lessonAttendance.upsert({
            where: {
              lessonSessionId_enrollmentId: {
                lessonSessionId: session.id,
                enrollmentId: enrollment.id,
              },
            },
            update: {
              status: parsed.data.enrollmentIds.includes(enrollment.id)
                ? "PRESENT"
                : "ABSENT",
              markedByUserId: user.id,
              markedAt: new Date(),
            },
            create: {
              lessonSessionId: session.id,
              enrollmentId: enrollment.id,
              status: parsed.data.enrollmentIds.includes(enrollment.id)
                ? "PRESENT"
                : "ABSENT",
              markedByUserId: user.id,
            },
          }),
        ),
      );
      await writeAudit(
        tx,
        user.id,
        "LESSON_ATTENDANCE_SAVED",
        "LessonSession",
        session.id,
        {
          presentCount: parsed.data.enrollmentIds.length,
          totalCount: enrollments.length,
        },
      );
      return session.courseId;
    });
    revalidatePath(`/dersler/${courseId}/oturumlar`);
    return actionSuccess("Yoklama toplu olarak kaydedildi.");
  } catch (error) {
    return failed("saveBulkAttendance", error, "Yoklama kaydedilemedi.");
  }
}

export async function createLessonSession(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = sessionSchema.safeParse({
    courseId: formValue(formData, "courseId"),
    sessionDate: formValue(formData, "sessionDate"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    await db.$transaction(async (tx) => {
      const session = await tx.lessonSession.create({
        data: {
          courseId: parsed.data.courseId,
          sessionDate: new Date(parsed.data.sessionDate),
        },
      });
      await writeAudit(
        tx,
        user.id,
        "LESSON_SESSION_CREATED",
        "LessonSession",
        session.id,
        { courseId: session.courseId, sessionDate: parsed.data.sessionDate },
      );
    });
    revalidatePath(`/dersler/${parsed.data.courseId}`);
    return actionSuccess("Ders oturumu planlandı.");
  } catch (error) {
    return failed(
      "createLessonSession",
      error,
      "Oturum oluşturulamadı; bu tarih için zaten bir oturum olabilir.",
    );
  }
}

export async function completeLessonSession(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = sessionIdSchema.safeParse({
    sessionId: formValue(formData, "sessionId"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const courseId = await db.$transaction(
      async (tx) => {
        const session = await tx.lessonSession.findUniqueOrThrow({
          where: { id: parsed.data.sessionId },
          include: { course: true },
        });
        if (session.status !== "PLANNED")
          throw new Error("SESSION_NOT_PLANNED");
        const completed = await tx.lessonSession.count({
          where: {
            courseId: session.courseId,
            status: "COMPLETED",
            sessionDate: {
              gte: new Date(Date.UTC(session.sessionDate.getUTCFullYear(), session.sessionDate.getUTCMonth(), 1)),
              lt: new Date(Date.UTC(session.sessionDate.getUTCFullYear(), session.sessionDate.getUTCMonth() + 1, 1)),
            },
          },
        });
        if (completed >= session.course.monthlySessionCount)
          throw new Error("MONTHLY_SESSION_LIMIT");
        await tx.lessonSession.update({
          where: { id: session.id },
          data: { status: "COMPLETED" },
        });
        await writeAudit(
          tx,
          user.id,
          "LESSON_SESSION_COMPLETED",
          "LessonSession",
          session.id,
          { billing: "MONTHLY_STUDENT_CHARGE" },
        );
        return session.courseId;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
    revalidatePath(`/dersler/${courseId}`);
    revalidatePath("/ogrenciler");
    return actionSuccess("Oturum tamamlandı. Borçlar aylık tahakkuklar üzerinden yönetilir.");
  } catch (error) {
    return failed(
      "completeLessonSession",
      error,
      "Oturum tamamlanamadı. Oturum durumunu ve aylık planlı oturum sayısını kontrol edin.",
    );
  }
}

export async function cancelLessonSession(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = sessionIdSchema.safeParse({
    sessionId: formValue(formData, "sessionId"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const courseId = await db.$transaction(async (tx) => {
      const session = await tx.lessonSession.findUniqueOrThrow({
        where: { id: parsed.data.sessionId },
      });
      if (session.status === "CANCELLED") throw new Error("SESSION_CANCELLED");
      await tx.lessonSession.update({
        where: { id: session.id },
        data: { status: "CANCELLED" },
      });
      await writeAudit(
        tx,
        user.id,
        "LESSON_SESSION_CANCELLED",
        "LessonSession",
        session.id,
      );
      return session.courseId;
    });
    revalidatePath(`/dersler/${courseId}`);
    revalidatePath("/ogrenciler");
    return actionSuccess("Oturum iptal edildi. Aylık tahakkuklar etkilenmedi.");
  } catch (error) {
    return failed("cancelLessonSession", error);
  }
}

function billingMonthDate(month: string) {
  return new Date(`${month}-01T00:00:00.000Z`);
}

function previousBillingMonthDate(month: string) {
  const date = billingMonthDate(month);
  date.setUTCMonth(date.getUTCMonth() - 1);
  return date;
}

export async function upsertStudentMonthlyCharge(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = monthlyChargeSchema.safeParse({
    studentId: formValue(formData, "studentId"),
    month: formValue(formData, "month"),
    expectedAmount: formValue(formData, "expectedAmount"),
    note: formValue(formData, "note"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const changed = await db.$transaction(async (tx) => {
      const student = await tx.student.findFirstOrThrow({
        where: { id: parsed.data.studentId, isActive: true },
      });
      const billingMonth = billingMonthDate(parsed.data.month);
      const existing = await tx.studentMonthlyCharge.findUnique({
        where: {
          studentId_billingMonth: { studentId: student.id, billingMonth },
        },
      });
      if (
        existing &&
        existing.expectedAmount.equals(parsed.data.expectedAmount) &&
        existing.note === parsed.data.note
      )
        return false;
      const charge = await tx.studentMonthlyCharge.upsert({
        where: {
          studentId_billingMonth: { studentId: student.id, billingMonth },
        },
        create: {
          studentId: student.id,
          billingMonth,
          expectedAmount: parsed.data.expectedAmount,
          note: parsed.data.note,
          createdByUserId: user.id,
        },
        update: {
          expectedAmount: parsed.data.expectedAmount,
          note: parsed.data.note,
        },
      });
      await writeAudit(
        tx,
        user.id,
        existing ? "STUDENT_MONTHLY_CHARGE_UPDATED" : "STUDENT_MONTHLY_CHARGE_CREATED",
        "StudentMonthlyCharge",
        charge.id,
        {
          studentId: student.id,
          month: parsed.data.month,
          previous: existing
            ? { expectedAmount: existing.expectedAmount.toString(), note: existing.note }
            : null,
          next: { expectedAmount: charge.expectedAmount.toString(), note: charge.note },
        },
      );
      return true;
    });
    if (!changed) return actionSuccess("Değişiklik bulunamadı.");
    revalidatePath("/tahsilatlar");
    return actionSuccess("Aylık tahakkuk kaydedildi.");
  } catch (error) {
    return failed("upsertStudentMonthlyCharge", error, "Aylık tahakkuk kaydedilemedi.");
  }
}

export async function createMonthlyChargesForActiveStudents(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = bulkMonthlyChargeSchema.safeParse({
    month: formValue(formData, "month"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const count = await db.$transaction(async (tx) => {
      const billingMonth = billingMonthDate(parsed.data.month);
      const nextBillingMonth = new Date(billingMonth);
      nextBillingMonth.setUTCMonth(nextBillingMonth.getUTCMonth() + 1);
      const students = await tx.student.findMany({
        where: { isActive: true, enrollments: { some: { status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } } } },
        select: {
          id: true,
          enrollments: {
            where: { status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } },
            select: { agreedFeeAmount: true },
          },
        },
      });
      const result = await tx.studentMonthlyCharge.createMany({
        data: students.map((student) => ({
          studentId: student.id,
          billingMonth,
          expectedAmount: student.enrollments.reduce(
            (total, enrollment) => total.plus(enrollment.agreedFeeAmount),
            new Prisma.Decimal(0),
          ),
          note: "Aktif kesin kayıt ücretlerinden otomatik oluşturuldu.",
          createdByUserId: user.id,
        })),
        skipDuplicates: true,
      });
      await writeAudit(tx, user.id, "STUDENT_MONTHLY_CHARGES_BULK_CREATED", "StudentMonthlyCharge", null, {
        month: parsed.data.month,
        created: result.count,
      });
      return result.count;
    });
    revalidatePath("/tahsilatlar");
    return actionSuccess(`${count} öğrenci için aylık tahakkuk oluşturuldu.`);
  } catch (error) {
    return failed("createMonthlyChargesForActiveStudents", error, "Toplu aylık tahakkuk oluşturulamadı.");
  }
}

export async function createAttendanceCarryoverCharges(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = carryoverChargeSchema.safeParse({ month: formValue(formData, "month") });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const result = await db.$transaction(async (tx) => {
      const billingMonth = billingMonthDate(parsed.data.month);
      const nextBillingMonth = new Date(billingMonth);
      nextBillingMonth.setUTCMonth(nextBillingMonth.getUTCMonth() + 1);
      const sourceMonth = previousBillingMonthDate(parsed.data.month);
      const nextSourceMonth = billingMonth;
      const [eligibleEnrollments, previousPayments] = await Promise.all([
        tx.enrollment.findMany({
          where: {
            status: "ACTIVE",
            enrollmentDate: { lt: nextSourceMonth },
            student: { isActive: true },
          },
          include: { student: true },
        }),
        tx.studentAccountEntry.groupBy({
          by: ["studentId"],
          where: {
            entryType: "PAYMENT",
            OR: [
              { monthlyCharge: { billingMonth: sourceMonth } },
              { monthlyChargeId: null, occurredOn: { gte: sourceMonth, lt: nextSourceMonth } },
            ],
          },
          _sum: { amount: true },
        }),
      ]);
      const paidByStudent = new Map(previousPayments.map((row) => [row.studentId, row._sum.amount ?? new Prisma.Decimal(0)]));
      const grouped = new Map<string, { studentId: string; enrollmentId: string; count: number; fee: Prisma.Decimal }>();
      for (const enrollment of eligibleEnrollments) {
        if (paidByStudent.get(enrollment.studentId)?.greaterThan(0) ?? false) continue;
        const effectiveStart = enrollment.enrollmentDate > sourceMonth
          ? enrollment.enrollmentDate
          : sourceMonth;
        const daysUntilMonthEnd = Math.max(
          1,
          Math.ceil((nextSourceMonth.getTime() - effectiveStart.getTime()) / (1000 * 60 * 60 * 24)),
        );
        const count = Math.min(
          enrollment.monthlySessionCount,
          Math.max(1, Math.ceil(daysUntilMonthEnd / 7)),
        );
        grouped.set(enrollment.id, {
          studentId: enrollment.studentId,
          enrollmentId: enrollment.id,
          count,
          fee: enrollment.agreedFeeAmount,
        });
      }
      let lines = 0;
      const students = new Set<string>();
      for (const item of grouped.values()) {
        const activeEnrollments = await tx.enrollment.findMany({
          where: { studentId: item.studentId, status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } },
          select: { agreedFeeAmount: true },
        });
        if (!activeEnrollments.length) continue;
        const currentMonthBase = activeEnrollments.reduce((sum, enrollment) => sum.plus(enrollment.agreedFeeAmount), new Prisma.Decimal(0));
        let charge = await tx.studentMonthlyCharge.findUnique({ where: { studentId_billingMonth: { studentId: item.studentId, billingMonth } } });
        if (!charge) {
          charge = await tx.studentMonthlyCharge.create({
            data: { studentId: item.studentId, billingMonth, expectedAmount: currentMonthBase, note: "Aktif kesin kayıt ücretlerinden otomatik oluşturuldu.", createdByUserId: user.id },
          });
        }
        const unitAmount = item.fee.dividedBy(4);
        const amount = unitAmount.mul(item.count);
        const line = await tx.studentMonthlyCarryoverLine.createMany({
          data: [{ monthlyChargeId: charge.id, enrollmentId: item.enrollmentId, sourceMonth, lessonCount: item.count, unitAmount, amount, createdByUserId: user.id }],
          skipDuplicates: true,
        });
        if (line.count) {
          await tx.studentMonthlyCharge.update({ where: { id: charge.id }, data: { expectedAmount: { increment: amount } } });
          lines += 1;
          students.add(item.studentId);
        }
      }
      await writeAudit(tx, user.id, "STUDENT_REGISTRATION_DATE_CARRYOVER_CREATED", "StudentMonthlyCharge", null, {
        month: parsed.data.month, sourceMonth: sourceMonth.toISOString().slice(0, 7), pricing: "monthly-fee-divided-by-4-registration-date", lines, students: students.size,
      });
      return { lines, students: students.size };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
    revalidatePath("/tahsilatlar");
    revalidatePath("/ogrenciler");
    return actionSuccess(`${result.students} öğrenci için ${result.lines} devreden ders satırı oluşturuldu.`);
  } catch (error) {
    return failed("createAttendanceCarryoverCharges", error, "Devreden ders tahakkukları oluşturulamadı.");
  }
}

async function allocatePaymentToCarryoverLines(
  tx: Prisma.TransactionClient,
  payment: { id: string; monthlyChargeId: string | null; amount: Prisma.Decimal; enrollmentId: string | null },
) {
  if (!payment.monthlyChargeId || !payment.amount.greaterThan(0)) return;
  const lines = await tx.studentMonthlyCarryoverLine.findMany({
    where: {
      monthlyChargeId: payment.monthlyChargeId,
      enrollmentId: payment.enrollmentId ?? undefined,
      amount: { gt: 0 },
    },
    include: { paymentAllocations: { select: { amount: true } } },
    orderBy: [{ sourceMonth: "asc" }, { createdAt: "asc" }],
  });
  let available = new Prisma.Decimal(payment.amount);
  for (const line of lines) {
    if (available.lessThanOrEqualTo(0)) break;
    const alreadyAllocated = line.paymentAllocations.reduce(
      (sum, allocation) => sum.plus(allocation.amount),
      new Prisma.Decimal(0),
    );
    const outstanding = Prisma.Decimal.max(
      new Prisma.Decimal(0),
      line.amount.minus(alreadyAllocated),
    );
    if (outstanding.lessThanOrEqualTo(0)) continue;
    const amount = Prisma.Decimal.min(available, outstanding);
    await tx.studentCarryoverPaymentAllocation.create({
      data: { carryoverLineId: line.id, paymentEntryId: payment.id, amount },
    });
    available = available.minus(amount);
  }
}

async function ensureMonthlyChargeForPayment(
  tx: Prisma.TransactionClient,
  userId: string,
  studentId: string,
  month: string,
) {
  const billingMonth = billingMonthDate(month);
  const nextBillingMonth = new Date(billingMonth);
  nextBillingMonth.setUTCMonth(nextBillingMonth.getUTCMonth() + 1);
  let charge = await tx.studentMonthlyCharge.findFirst({
    where: { studentId, billingMonth },
  });
  const activeEnrollments = await tx.enrollment.findMany({
    where: { studentId, status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } },
    select: { agreedFeeAmount: true },
  });
  if (!activeEnrollments.length) {
    const enrollment = await tx.enrollment.findFirst({
      where: { studentId },
      select: { id: true },
    });
    if (!enrollment) throw new Error("STUDENT_WITHOUT_ENROLLMENT");
  }
  const hasActiveEnrollment = activeEnrollments.length > 0;

  const derivedExpectedAmount = activeEnrollments.reduce(
    (total, enrollment) => total.plus(enrollment.agreedFeeAmount),
    new Prisma.Decimal(0),
  );
  if (!charge) {
    charge = await tx.studentMonthlyCharge.create({
      data: {
        studentId,
        billingMonth,
        expectedAmount: derivedExpectedAmount,
        note: hasActiveEnrollment
          ? automaticMonthlyChargeNote
          : inactivePaymentMonthlyChargeNote,
        createdByUserId: userId,
      },
    });
    await writeAudit(tx, userId, "STUDENT_MONTHLY_CHARGE_AUTO_CREATED", "StudentMonthlyCharge", charge.id, {
      studentId,
      month,
      expectedAmount: derivedExpectedAmount.toString(),
    });
  } else if (charge.note === automaticMonthlyChargeNote) {
    await syncAutomaticMonthlyChargesForStudent(tx, userId, studentId);
    charge = await tx.studentMonthlyCharge.findUniqueOrThrow({
      where: { id: charge.id },
    });
  }
  return charge;
}

async function validatePaymentCourse(
  tx: Prisma.TransactionClient,
  { studentId, enrollmentId, paidOn }: { studentId: string; enrollmentId: string | null; paidOn: string },
  activeOnly: boolean,
) {
  if (!enrollmentId) return;
  const nextMonth = billingMonthDate(paidOn.slice(0, 7));
  nextMonth.setUTCMonth(nextMonth.getUTCMonth() + 1);
  const enrollment = await tx.enrollment.findFirst({
    where: { id: enrollmentId, studentId, status: activeOnly ? "ACTIVE" : undefined, enrollmentDate: { lt: nextMonth } },
    select: { id: true },
  });
  if (!enrollment) throw new Error("INVALID_PAYMENT_COURSE");
}

export async function recordStudentPayment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = paymentSchema.safeParse({
    enrollmentId: formValue(formData, "enrollmentId"),
    studentId: formValue(formData, "studentId"),
    paymentRequestId: formValue(formData, "paymentRequestId"),
    amount: formValue(formData, "amount"),
    month: formValue(formData, "month"),
    paidOn: formValue(formData, "paidOn"),
    note: formValue(formData, "note"),
    applyToCarryover: formValue(formData, "applyToCarryover"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    let paymentRequestId = parsed.data.paymentRequestId;
    const paymentMonth = parsed.data.paidOn.slice(0, 7);
    const created = await db.$transaction(async (tx) => {
      const alreadyRecorded = await tx.studentAccountEntry.findUnique({
        where: { paymentRequestId },
        select: {
          enrollmentId: true,
          studentId: true,
          amount: true,
          occurredOn: true,
          monthlyCharge: { select: { billingMonth: true } },
        },
      });
      if (alreadyRecorded) {
        const isSamePayment =
          alreadyRecorded.enrollmentId === parsed.data.enrollmentId &&
          alreadyRecorded.studentId === parsed.data.studentId &&
          alreadyRecorded.amount.equals(parsed.data.amount) &&
          alreadyRecorded.occurredOn.toISOString().slice(0, 10) === parsed.data.paidOn &&
          alreadyRecorded.monthlyCharge?.billingMonth.toISOString().slice(0, 7) === paymentMonth;
        if (isSamePayment) return false;

        // An open page can retain an old request id after a successful payment.
        // Preserve duplicate-submit protection, but do not block a distinct payment.
        paymentRequestId = randomUUID();
      }
      await validatePaymentCourse(tx, parsed.data, true);
      await tx.student.findUniqueOrThrow({ where: { id: parsed.data.studentId } });
      const charge = await ensureMonthlyChargeForPayment(
        tx,
        user.id,
        parsed.data.studentId,
        paymentMonth,
      );
      const entry = await tx.studentAccountEntry.create({
        data: {
          studentId: parsed.data.studentId,
          monthlyChargeId: charge?.id,
          enrollmentId: parsed.data.enrollmentId,
          paymentRequestId,
          entryType: "PAYMENT",
          amount: parsed.data.amount,
          note: parsed.data.note,
          occurredOn: new Date(parsed.data.paidOn),
          createdByUserId: user.id,
        },
      });
      if (parsed.data.applyToCarryover)
        await allocatePaymentToCarryoverLines(tx, entry);
      await writeAudit(
        tx,
        user.id,
        "STUDENT_PAYMENT_RECORDED",
        "StudentAccountEntry",
        entry.id,
        {
          studentId: parsed.data.studentId,
          monthlyChargeId: charge?.id ?? null,
          enrollmentId: entry.enrollmentId,
          month: paymentMonth,
          amount: parsed.data.amount.toString(),
          paidOn: parsed.data.paidOn,
        },
      );
      return true;
    });
    if (!created) return actionSuccess("Bu ödeme zaten kaydedilmiş.");
    revalidatePath(`/ogrenciler/${parsed.data.studentId}`);
    revalidatePath("/ogrenciler");
    revalidatePath("/tahsilatlar");
    revalidatePath("/gelirler");
    return actionSuccess("Ödeme kaydedildi ve ödeme tarihinin ait olduğu ayın tahakkukuna bağlandı.");
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_PAYMENT_COURSE")
      return actionError("Ödeme ayı için öğrencinin geçerli bir dersini seçin.");
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      return actionSuccess("Bu ödeme zaten kaydedilmiş.");
    }
    return failed("recordStudentPayment", error);
  }
}

export async function updateStudentProfile(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = studentProfileSchema.safeParse({
    studentId: formValue(formData, "studentId"),
    firstName: formValue(formData, "firstName"),
    lastName: formValue(formData, "lastName"),
    phone: formValue(formData, "phone"),
    birthDate: formValue(formData, "birthDate"),
    district: formValue(formData, "district"),
    address: formValue(formData, "address"),
    classLevel: formValue(formData, "classLevel"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);

  const phone = parsed.data.phone ? normalizePhone(parsed.data.phone) : null;
  if (parsed.data.phone && !phone)
    return actionError("Geçerli bir Türkiye telefon numarası girin.");

  try {
    const { user } = await secure(["ADMIN", "OPERATOR"], async () => null);
    const changed = await db.$transaction(async (tx) => {
      const student = await tx.student.findUniqueOrThrow({
        where: { id: parsed.data.studentId },
      });
      const birthDate = parsed.data.birthDate
        ? new Date(parsed.data.birthDate)
        : null;
      const previous = {
        firstName: student.firstName,
        lastName: student.lastName,
        phone: student.phone,
        birthDate: student.birthDate?.toISOString().slice(0, 10) ?? null,
        district: student.district,
        address: student.address,
        classLevel: student.classLevel,
      };
      const next = {
        firstName: parsed.data.firstName,
        lastName: parsed.data.lastName,
        phone,
        birthDate: parsed.data.birthDate,
        district: parsed.data.district,
        address: parsed.data.address,
        classLevel: parsed.data.classLevel,
      };
      const hasChanges = Object.entries(next).some(
        ([key, value]) => previous[key as keyof typeof previous] !== value,
      );
      if (!hasChanges) return false;

      await tx.student.update({
        where: { id: student.id },
        data: {
          firstName: next.firstName,
          lastName: next.lastName,
          phone: next.phone,
          birthDate,
          district: next.district,
          address: next.address,
          classLevel: next.classLevel,
        },
      });
      await writeAudit(tx, user.id, "STUDENT_PROFILE_UPDATED", "Student", student.id, {
        previous,
        next,
      });
      return true;
    });
    if (!changed) return actionSuccess("Değişiklik bulunamadı.");
    revalidatePath(`/ogrenciler/${parsed.data.studentId}`);
    revalidatePath("/ogrenciler");
    return actionSuccess("Öğrenci profili güncellendi.");
  } catch (error) {
    return failed("updateStudentProfile", error, "Öğrenci profili güncellenemedi.");
  }
}

export async function updateStudentPayment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = paymentChangeSchema.safeParse({
    enrollmentId: formValue(formData, "enrollmentId"),
    entryId: formValue(formData, "entryId"),
    studentId: formValue(formData, "studentId"),
    amount: formValue(formData, "amount"),
    paidOn: formValue(formData, "paidOn"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    await db.$transaction(async (tx) => {
      const payment = await tx.studentAccountEntry.findFirstOrThrow({
        where: {
          id: parsed.data.entryId,
          studentId: parsed.data.studentId,
          entryType: "PAYMENT",
          amount: { gt: 0 },
        },
      });
      const reversed = await tx.auditLog.findFirst({
        where: { action: "STUDENT_PAYMENT_REVERSED", metadata: { path: ["reversalOfEntryId"], equals: payment.id } },
      });
      if (reversed) throw new Error("PAYMENT_ALREADY_REVERSED");
      await validatePaymentCourse(tx, parsed.data, false);
      const dateChanged = parsed.data.paidOn !== payment.occurredOn.toISOString().slice(0, 10);
      const amountChanged = !payment.amount.equals(parsed.data.amount);
      const charge = dateChanged || amountChanged
        ? await ensureMonthlyChargeForPayment(tx, user.id, payment.studentId, parsed.data.paidOn.slice(0, 7))
        : null;
      const updated = await tx.studentAccountEntry.update({
        where: { id: payment.id },
        data: {
          amount: parsed.data.amount,
          occurredOn: new Date(parsed.data.paidOn),
          enrollmentId: parsed.data.enrollmentId,
          monthlyChargeId: charge?.id ?? payment.monthlyChargeId,
        },
      });
      if (dateChanged || amountChanged) {
        const removed = await tx.studentCarryoverPaymentAllocation.deleteMany({
          where: { paymentEntryId: payment.id },
        });
        if (removed.count) await allocatePaymentToCarryoverLines(tx, updated);
      }
      await writeAudit(
        tx,
        user.id,
        "STUDENT_PAYMENT_UPDATED",
        "StudentAccountEntry",
        updated.id,
        {
          studentId: parsed.data.studentId,
          previousAmount: payment.amount.toString(),
          previousEnrollmentId: payment.enrollmentId,
          enrollmentId: updated.enrollmentId,
          previousPaidOn: payment.occurredOn.toISOString().slice(0, 10),
          amount: updated.amount.toString(),
          paidOn: parsed.data.paidOn,
        },
      );
    });
    revalidatePath(`/ogrenciler/${parsed.data.studentId}`);
    revalidatePath("/ogrenciler");
    revalidatePath("/tahsilatlar");
    revalidatePath("/gelirler");
    return actionSuccess("Ödeme güncellendi.");
  } catch (error) {
    if (error instanceof Error && error.message === "INVALID_PAYMENT_COURSE")
      return actionError("Ödeme ayı için öğrencinin geçerli bir dersini seçin.");
    if (error instanceof Error && error.message === "PAYMENT_ALREADY_REVERSED")
      return actionError("İptal edilmiş ödeme düzenlenemez.");
    return failed("updateStudentPayment", error, "Ödeme güncellenemedi.");
  }
}

export async function reverseStudentPayment(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = paymentReversalSchema.safeParse({
    entryId: formValue(formData, "entryId"),
    studentId: formValue(formData, "studentId"),
  });
  if (!parsed.success) return invalid();
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    await db.$transaction(async (tx) => {
      const payment = await tx.studentAccountEntry.findFirstOrThrow({
        where: {
          id: parsed.data.entryId,
          studentId: parsed.data.studentId,
          entryType: "PAYMENT",
          amount: { gt: 0 },
        },
      });
      const reversalExists = await tx.auditLog.findFirst({
        where: {
          action: "STUDENT_PAYMENT_REVERSED",
          metadata: { path: ["reversalOfEntryId"], equals: payment.id },
        },
      });
      if (reversalExists) throw new Error("PAYMENT_ALREADY_REVERSED");
      const reversal = await tx.studentAccountEntry.create({
        data: {
          studentId: payment.studentId,
          monthlyChargeId: payment.monthlyChargeId,
          enrollmentId: payment.enrollmentId,
          entryType: "PAYMENT",
          amount: payment.amount.negated(),
          // An cancellation offsets the payment in the same monthly report,
          // so a removed payment cannot remain in that month's total.
          occurredOn: payment.occurredOn,
          createdByUserId: user.id,
        },
      });
      await tx.studentCarryoverPaymentAllocation.deleteMany({
        where: { paymentEntryId: payment.id },
      });
      await writeAudit(
        tx,
        user.id,
        "STUDENT_PAYMENT_REVERSED",
        "StudentAccountEntry",
        reversal.id,
        {
          studentId: payment.studentId,
          reversalOfEntryId: payment.id,
          amount: payment.amount.toString(),
        },
      );
    });
    revalidatePath(`/ogrenciler/${parsed.data.studentId}`);
    revalidatePath("/ogrenciler");
    revalidatePath("/tahsilatlar");
    revalidatePath("/gelirler");
    return actionSuccess("Ödeme iptal edildi; bakiyeye ters kayıt işlendi.");
  } catch (error) {
    return failed("reverseStudentPayment", error, "Ödeme iptal edilemedi.");
  }
}

const strongPassword = z
  .string()
  .min(14)
  .max(200)
  .refine(
    (value) =>
      /[A-ZÇĞİÖŞÜ]/.test(value) &&
      /[a-zçğıöşü]/.test(value) &&
      /\d/.test(value),
    {
      message:
        "Parola en az 14 karakter, büyük/küçük harf ve rakam içermelidir.",
    },
  );
const userSchema = z.object({
  displayName: requiredText(120),
  email: z.string().trim().toLowerCase().email().max(254),
  role: z.enum(["ADMIN", "OPERATOR", "VIEWER"]),
  password: strongPassword,
});

export async function createAppUser(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = userSchema.safeParse({
    displayName: formValue(formData, "displayName"),
    email: formValue(formData, "email"),
    role: formValue(formData, "role"),
    password: formValue(formData, "password"),
  });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    const passwordHash = await hashPassword(parsed.data.password);
    await db.$transaction(async (tx) => {
      const created = await tx.appUser.create({
        data: {
          displayName: parsed.data.displayName,
          email: parsed.data.email,
          role: parsed.data.role,
          passwordHash,
        },
      });
      await writeAudit(tx, user.id, "APP_USER_CREATED", "AppUser", created.id, {
        role: created.role,
      });
    });
    revalidatePath("/kullanicilar");
    return actionSuccess("Kullanıcı oluşturuldu.");
  } catch (error) {
    return failed(
      "createAppUser",
      error,
      "Kullanıcı oluşturulamadı; e-posta daha önce kullanılmış olabilir.",
    );
  }
}

export async function updateAppUser(
  _state: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const parsed = z
    .object({
      id,
      role: z.enum(["ADMIN", "OPERATOR", "VIEWER"]),
      password: z.union([z.literal(""), strongPassword]),
      isActive: z
        .enum(["true", "false"])
        .transform((value) => value === "true"),
    })
    .safeParse({
      id: formValue(formData, "id"),
      role: formValue(formData, "role"),
      password: formValue(formData, "password"),
      isActive: formValue(formData, "isActive"),
    });
  if (!parsed.success)
    return actionError(parsed.error.issues[0]?.message ?? invalid().message);
  try {
    const { user } = await secure(["ADMIN"], async () => null);
    if (
      parsed.data.id === user.id &&
      (!parsed.data.isActive || parsed.data.role !== "ADMIN")
    )
      return actionError(
        "Kendi yönetici hesabınızı pasifleştiremez veya rolünü düşüremezsiniz.",
      );
    const passwordHash = parsed.data.password
      ? await hashPassword(parsed.data.password)
      : undefined;
    await db.$transaction(async (tx) => {
      const updated = await tx.appUser.update({
        where: { id: parsed.data.id },
        data: {
          role: parsed.data.role,
          isActive: parsed.data.isActive,
          ...(passwordHash
            ? { passwordHash, failedLoginCount: 0, lockedUntil: null }
            : {}),
        },
      });
      if (!updated.isActive || passwordHash)
        await tx.userSession.deleteMany({ where: { userId: updated.id } });
      await writeAudit(tx, user.id, "APP_USER_UPDATED", "AppUser", updated.id, {
        role: updated.role,
        isActive: updated.isActive,
        passwordRotated: Boolean(passwordHash),
      });
    });
    revalidatePath("/kullanicilar");
    return actionSuccess("Kullanıcı güncellendi.");
  } catch (error) {
    return failed("updateAppUser", error);
  }
}
