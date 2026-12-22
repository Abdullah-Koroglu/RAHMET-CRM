import { Prisma } from "@prisma/client";
import { describe, expect, it } from "vitest";
import { annualIncome, courseIncome, reportPeriod } from "./income";

const money = (value: string) => new Prisma.Decimal(value);
const fee = (name: string, amount: string) => ({ id: name, course: { name }, agreedFeeAmount: money(amount) });
const quran = fee("Kur’an", "600");
const fiqh = fee("Fıkıh", "300");
const student = { id: "1", firstName: "Ali", lastName: "Test", enrollments: [quran, fiqh] };
const payment = (value: string, enrollment: typeof quran | null = null) => ({
  amount: money(value), enrollment, carryoverAllocations: [],
});

describe("income reports", () => {
  it("uses the student's discounted fees for a pooled payment", () => {
    const result = courseIncome([{ ...student,
      enrollments: [fee("Bendir", "1500"), fee("Makam", "750")],
      accountEntries: [payment("2250")],
    }]);
    expect(result.courses.map(({ name, amount }) => [name, amount.toString()]))
      .toEqual([["Bendir", "1500"], ["Makam", "750"]]);
    expect(result.courses[1].students[0].amount.toString()).toBe("750");
    expect(result.unassigned).toHaveLength(0);
  });

  it("nets installments and reversals without counting explicit or carried fees twice", () => {
    const result = courseIncome([{ ...student, accountEntries: [
      payment("200", quran), payment("200"), payment("-200"), payment("300"),
      { ...payment("475"), carryoverAllocations: [
        { amount: money("75"), carryoverLine: { enrollment: fiqh } },
      ] },
    ] }]);
    expect(result.courses.map((row) => row.amount.toString())).toEqual(["600", "375"]);
    expect(result.unassigned).toHaveLength(0);
  });

  it("matches a unique subset but does not guess between equally priced courses", () => {
    const result = courseIncome([
      { ...student, enrollments: [quran, fiqh, fee("Siyer", "200")], accountEntries: [payment("800")] },
      { ...student, id: "2", enrollments: [fiqh, fee("Siyer", "300")], accountEntries: [payment("300")] },
    ]);
    expect(result.courses.map((row) => row.name)).toEqual(["Kur’an", "Siyer"]);
    expect(result.unassigned[0].id).toBe("2");
    expect(result.unassignedTotal.toString()).toBe("300");
  });

  it("separates credit and keeps free courses out of revenue", () => {
    const result = courseIncome([{ ...student, enrollments: [quran, fiqh, fee("Siyer", "0")],
      accountEntries: [payment("900"), payment("300")],
    }]);
    expect(result.courses.map((row) => row.amount.toString())).toEqual(["600", "300"]);
    expect(result.unassignedTotal.toString()).toBe("300");
  });

  it("uses Istanbul's current month by default and rolls December into January", () => {
    const period = reportPeriod("2026-13", new Date("2026-11-30T21:10:00Z"));
    expect(period.month).toBe("2026-12");
    expect(period.start).toEqual(new Date("2026-12-01"));
    expect(period.end).toEqual(new Date("2027-01-01"));
    expect(period.yearRange).toEqual({ gte: new Date("2026-01-01"), lt: new Date("2027-01-01") });
  });

  it("keeps ambiguous receipts separate and nets reversals against the original course", () => {
    const result = courseIncome([{ ...student, accountEntries: [
      payment("120.10", quran), payment("-120.10", quran), payment("50", fiqh),
      payment("100.03"), payment("-0.02"),
    ] }]);
    expect(result.courses.map((row) => row.name)).toEqual(["Fıkıh"]);
    expect(result.courses[0].amount.toString()).toBe("50");
    expect(result.unassignedTotal.toString()).toBe("100.01");
  });

  it("uses the only enrollment for a legacy payment and preserves receipts without enrollments", () => {
    const result = courseIncome([
      { ...student, enrollments: [quran], accountEntries: [payment("120")] },
      { ...student, id: "2", enrollments: [], accountEntries: [payment("25")] },
    ]);
    expect(result.courses[0].amount.toString()).toBe("120");
    expect(result.unassigned[0].id).toBe("2");
    expect(result.unassignedTotal.toString()).toBe("25");
  });

  it("counts carryover amounts once and assigns only the remainder", () => {
    const result = courseIncome([{ ...student, accountEntries: [{
      ...payment("180", fiqh),
      carryoverAllocations: [{ amount: money("75.25"), carryoverLine: { enrollment: quran } }],
    }] }]);
    expect(result.courses.map((row) => [row.name, row.amount.toString()]))
      .toEqual([["Fıkıh", "104.75"], ["Kur’an", "75.25"]]);
    expect(result.unassigned).toHaveLength(0);
  });

  it("separates academies and workshops by payment month and reconciles yearly totals", () => {
    const paidOn = new Date("2026-02-28");
    const registration = { workshop: { id: "a", title: "Ebru", eventDate: new Date("2026-03-01") } };
    const result = annualIncome(
      [{ occurredOn: paidOn, _sum: { amount: money("500.20") } }],
      [
        { paidOn, amount: money("20.05"), registration },
        { paidOn, amount: money("30"), registration },
        { paidOn: new Date("2026-03-01"), amount: money("45"), registration },
      ],
      [
        { paidOn, amount: money("100"), enrollment: { academy: "PRIMARY" } },
        { paidOn, amount: money("200"), enrollment: { academy: "MIDDLE" } },
        { paidOn, amount: money("300"), enrollment: { academy: "HIGH" } },
      ],
      1,
    );
    expect(result.months).toHaveLength(12);
    expect(result.months[0].total.toString()).toBe("0");
    expect(result.months[1].MIDDLE.toString()).toBe("200");
    expect(result.months[1].total.toString()).toBe("1150.25");
    expect(result.events[0].amount.toString()).toBe("50.05");
    expect(result.yearTotal.total.toString()).toBe("1195.25");
  });
});
