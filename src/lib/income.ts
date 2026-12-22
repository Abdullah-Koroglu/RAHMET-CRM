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

type Course = { course: { name: string } };
type StudentPayments = {
  id: string;
  firstName: string;
  lastName: string;
  enrollments: Course[];
  accountEntries: {
    amount: Prisma.Decimal;
    enrollment: Course | null;
    carryoverAllocations: { amount: Prisma.Decimal; carryoverLine: { enrollment: Course } }[];
  }[];
};

export function courseIncome(students: StudentPayments[]) {
  const courses = new Map<string, Prisma.Decimal>();
  const unassigned = [];
  const add = (name: string, amount: Prisma.Decimal) =>
    courses.set(name, (courses.get(name) ?? zero()).plus(amount));

  for (const student of students) {
    let unknown = zero();
    const onlyCourse = student.enrollments.length === 1 ? student.enrollments[0] : null;
    for (const payment of student.accountEntries) {
      let remainder = payment.amount;
      for (const part of payment.carryoverAllocations) {
        add(part.carryoverLine.enrollment.course.name, part.amount);
        remainder = remainder.minus(part.amount);
      }
      const target = payment.enrollment ?? onlyCourse;
      if (target) add(target.course.name, remainder);
      else unknown = unknown.plus(remainder);
    }
    if (!unknown.isZero()) {
      unassigned.push({ id: student.id, name: `${student.firstName} ${student.lastName}`, amount: unknown });
    }
  }
  return {
    courses: Array.from(courses, ([name, amount]) => ({ name, amount }))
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
