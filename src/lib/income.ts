import { Prisma, type AcademyType } from "@prisma/client";
import { monthRange } from "./finance";

const zero = () => new Prisma.Decimal(0);

export function reportPeriod(input: string, now = new Date()) {
  const month = /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(input)
    ? input
    : new Intl.DateTimeFormat("sv-SE", { year: "numeric", month: "2-digit", timeZone: "Europe/Istanbul" }).format(now);
  const { start, end } = monthRange(new Date(`${month}-01T00:00:00Z`));
  const year = start.getUTCFullYear();
  return {
    month, year, start, end,
    yearRange: { gte: new Date(Date.UTC(year, 0, 1)), lt: new Date(Date.UTC(year + 1, 0, 1)) },
  };
}

type Course = { id: string; course: { name: string } };
type Fee = Course & { agreedFeeAmount: Prisma.Decimal };
type StudentAmount = { id: string; name: string; amount: Prisma.Decimal };
type StudentPayments = {
  id: string;
  firstName: string;
  lastName: string;
  enrollments: Fee[];
  accountEntries: {
    amount: Prisma.Decimal;
    enrollment: Course | null;
    carryoverAllocations: { amount: Prisma.Decimal; carryoverLine: { enrollment: Course } }[];
  }[];
};

// Match only a unique combination of whole outstanding fees. Two equally
// priced courses must not be resolved by database order.
function matchingFees(fees: Fee[], amount: Prisma.Decimal) {
  if (fees.length === 1) return [{ ...fees[0], agreedFeeAmount: amount }];
  const matches: Fee[][] = [];
  const path: Fee[] = [];
  function visit(start: number, remaining: Prisma.Decimal) {
    if (remaining.isZero()) {
      matches.push([...path]);
      return;
    }
    for (let i = start; i < fees.length && matches.length < 2; i++) {
      if (fees[i].agreedFeeAmount.gt(remaining)) continue;
      path.push(fees[i]);
      visit(i + 1, remaining.minus(fees[i].agreedFeeAmount));
      path.pop();
    }
  }
  // Bound the search for unusual enrollment counts. Full payments never
  // require a search.
  if (fees.length <= 16) visit(0, amount);
  return matches.length === 1 ? matches[0] : [];
}

export function courseIncome(students: StudentPayments[]) {
  const courses = new Map<string, { name: string; amount: Prisma.Decimal; students: StudentAmount[] }>();
  const unassigned: (StudentAmount & { reason: string })[] = [];

  for (const student of students) {
    const person = { id: student.id, name: `${student.firstName} ${student.lastName}` };
    const totals = new Map<string, Prisma.Decimal>();
    const add = (name: string, amount: Prisma.Decimal) =>
      totals.set(name, (totals.get(name) ?? zero()).plus(amount));
    const specified = new Map<string, Prisma.Decimal>();
    let pooled = zero();
    for (const payment of student.accountEntries) {
      let remainder = payment.amount;
      for (const part of payment.carryoverAllocations) {
        add(part.carryoverLine.enrollment.course.name, part.amount);
        remainder = remainder.minus(part.amount);
      }
      if (payment.enrollment) {
        const { id, course } = payment.enrollment;
        add(course.name, remainder);
        specified.set(id, (specified.get(id) ?? zero()).plus(remainder));
      } else {
        pooled = pooled.plus(remainder);
      }
    }

    // Net installments and cancellations first. Carryover payments have
    // already been attributed and do not reduce this month's course fees.
    const fees = student.enrollments.map((e) => ({
      ...e, agreedFeeAmount: e.agreedFeeAmount.minus(specified.get(e.id) ?? zero()),
    })).filter((e) => e.agreedFeeAmount.gt(0));
    const due = fees.reduce((sum, e) => sum.plus(e.agreedFeeAmount), zero());
    let reason = "Ders seçimi gerekli";
    if (!student.enrollments.length) reason = "Ders kaydı yok";
    else if (pooled.gt(due)) reason = "Aylık ücreti aşan tutar";
    // Keep an unambiguous single-course receipt on that course, including
    // advances and payments for a registration that has since ended.
    if (student.enrollments.length === 1 && student.enrollments[0].agreedFeeAmount.gt(0)) {
      add(student.enrollments[0].course.name, pooled);
      pooled = zero();
    } else if (pooled.gt(0)) {
      const matched = pooled.gte(due) ? fees : matchingFees(fees, pooled);
      for (const fee of matched) {
        add(fee.course.name, fee.agreedFeeAmount);
        pooled = pooled.minus(fee.agreedFeeAmount);
      }
    }
    if (!pooled.isZero()) unassigned.push({ ...person, amount: pooled, reason });
    for (const [name, amount] of totals) {
      if (amount.isZero()) continue;
      const row = courses.get(name) ?? { name, amount: zero(), students: [] as StudentAmount[] };
      row.amount = row.amount.plus(amount);
      row.students.push({ ...person, amount });
      courses.set(name, row);
    }
  }
  return {
    courses: [...courses.values()]
      .filter(({ amount }) => !amount.isZero())
      .sort((a, b) => b.amount.comparedTo(a.amount)),
    unassigned,
    unassignedTotal: unassigned.reduce((sum, item) => sum.plus(item.amount), zero()),
  };
}

export const academies = [
  { key: "PRIMARY", name: "İlkokul", slug: "ilkokul" },
  { key: "MIDDLE", name: "Ortaokul", slug: "ortaokul" },
  { key: "HIGH", name: "Lise", slug: "lise" },
] as const;

function emptyTotals() {
  return { lessons: zero(), workshops: zero(), PRIMARY: zero(), MIDDLE: zero(), HIGH: zero(), total: zero() };
}

export function annualIncome(
  lessons: { occurredOn: Date; _sum: { amount: Prisma.Decimal | null } }[],
  workshops: { paidOn: Date; amount: Prisma.Decimal; registration: { workshop: { id: string; title: string; eventDate: Date } } }[],
  academyPayments: { paidOn: Date; amount: Prisma.Decimal; enrollment: { academy: AcademyType } }[],
  selectedMonth: number,
) {
  const months = Array.from({ length: 12 }, emptyTotals);
  const yearTotal = emptyTotals();
  const events = new Map<string, { id: string; title: string; eventDate: Date; amount: Prisma.Decimal }>();
  function add(date: Date, source: "lessons" | "workshops" | AcademyType, amount: Prisma.Decimal) {
    for (const row of [months[date.getUTCMonth()], yearTotal]) {
      row[source] = row[source].plus(amount);
      row.total = row.total.plus(amount);
    }
  }
  for (const entry of lessons) add(entry.occurredOn, "lessons", entry._sum.amount ?? zero());
  for (const { paidOn, amount, enrollment } of academyPayments) add(paidOn, enrollment.academy, amount);
  for (const { paidOn, amount, registration } of workshops) {
    add(paidOn, "workshops", amount);
    if (paidOn.getUTCMonth() !== selectedMonth) continue;
    const workshop = registration.workshop;
    const previous = events.get(workshop.id)?.amount ?? zero();
    events.set(workshop.id, { ...workshop, amount: previous.plus(amount) });
  }
  return { months, yearTotal, events: [...events.values()].sort((a, b) => b.amount.comparedTo(a.amount)) };
}
