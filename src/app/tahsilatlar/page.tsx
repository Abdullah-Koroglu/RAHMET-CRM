import Link from "next/link";
import { Prisma } from "@prisma/client";
import { z } from "zod";
import { AttendanceCarryoverDialog, BulkMonthlyChargeDialog, MonthlyPaymentDialog } from "@/components/monthly-charge-dialog";
import { PaymentActionsDialog } from "@/components/payment-actions-dialog";
import { PageHeader } from "@/components/page-header";
import { TableSortLink } from "@/components/table-sort-link";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { canMutateOperations, getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { formatDate, formatMoney } from "@/lib/format";
import { boundedQuery, single } from "@/lib/query";

export const dynamic = "force-dynamic";

const monthInput = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const monthDate = (month: string) => new Date(`${month}-01T00:00:00.000Z`);

function shiftMonth(month: string, shift: number) {
  const date = monthDate(month);
  date.setUTCMonth(date.getUTCMonth() + shift);
  return date.toISOString().slice(0, 7);
}

export default async function CollectionsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const user = await getCurrentUser();
  const params = await searchParams;
  const month = monthInput.catch(new Date().toISOString().slice(0, 7)).parse(single(params.month));
  const billingMonth = monthDate(month);
  const nextBillingMonth = monthDate(shiftMonth(month, 1));
  const q = boundedQuery(params.q);
  // Collections is primarily used to find people who still need to pay.
  // Open there by default; the other views remain available from the filter.
  const balanceFilter = z.enum(["ALL", "DEBT", "CREDIT", "ZERO"]).catch("DEBT").parse(single(params.balance));
  const sort = z.enum(["student", "expected", "paid", "remaining"]).catch("remaining").parse(single(params.sort));
  const direction = z.enum(["asc", "desc"]).catch("desc").parse(single(params.direction));

  const [students, paymentEntries] = await Promise.all([
    db.student.findMany({
      where: {
        isActive: true,
        enrollments: { some: { status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } } },
      },
      include: {
        monthlyCharges: {
          where: { billingMonth },
          include: { payments: { where: { entryType: "PAYMENT" } }, carryoverLines: { include: { enrollment: { select: { status: true, course: { select: { name: true } } } }, paymentAllocations: { select: { amount: true } } } } },
        },
        accountEntries: {
          where: {
            entryType: "PAYMENT",
            monthlyChargeId: null,
            occurredOn: { gte: billingMonth, lt: nextBillingMonth },
          },
        },
        enrollments: {
          where: { status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } },
          select: {
            id: true,
            agreedFeeAmount: true,
            enrollmentDate: true,
            course: { select: { name: true } },
          },
        },
      },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    }),
    db.studentAccountEntry.findMany({
      where: {
        entryType: "PAYMENT",
        student: {
          isActive: true,
          enrollments: { some: { status: "ACTIVE", enrollmentDate: { lt: nextBillingMonth } } },
        },
        OR: [
          { monthlyCharge: { billingMonth } },
          {
            monthlyChargeId: null,
            occurredOn: { gte: billingMonth, lt: nextBillingMonth },
          },
        ],
      },
      include: {
        student: { select: {
          id: true, firstName: true, lastName: true,
          enrollments: { select: { id: true, course: { select: { name: true, academicYear: { select: { displayName: true } } } } } },
        } },
        enrollment: { select: { course: { select: { name: true } } } },
        monthlyCharge: true,
      },
      orderBy: [{ occurredOn: "desc" }, { createdAt: "desc" }],
    }),
  ]);
  const rows = students.map((student) => {
    const charge = student.monthlyCharges[0] ?? null;
    const derivedExpected = student.enrollments.reduce(
      (sum, enrollment) => sum.plus(enrollment.agreedFeeAmount),
      new Prisma.Decimal(0),
    );
    const carryoverExpected = (charge?.carryoverLines ?? []).reduce(
      (sum, line) => line.enrollment.status === "ACTIVE" ? sum.plus(line.amount) : sum,
      new Prisma.Decimal(0),
    );
    // The collections screen is a live view of active courses for the selected
    // month. A registration starts contributing in its registration month, not
    // retroactively in earlier months.
    const expected = derivedExpected.plus(carryoverExpected);
    const expectedConfigured = expected.greaterThan(0);
    const chargePaid = charge
      ? charge.payments.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0))
      : new Prisma.Decimal(0);
    const directPaid = student.accountEntries.reduce(
      (sum, entry) => sum.plus(entry.amount),
      new Prisma.Decimal(0),
    );
    const paymentEntriesForMonth = [...(charge?.payments ?? []), ...student.accountEntries]
      .sort((left, right) => right.occurredOn.getTime() - left.occurredOn.getTime());
    const paid = chargePaid.plus(directPaid);
    const remaining = expectedConfigured
      ? Prisma.Decimal.max(new Prisma.Decimal(0), expected.minus(paid))
      : new Prisma.Decimal(0);
    const credit = expectedConfigured
      ? Prisma.Decimal.max(new Prisma.Decimal(0), paid.minus(expected))
      : new Prisma.Decimal(0);
    return { ...student, charge, expected, expectedConfigured, paid, directPaid, paymentEntriesForMonth, remaining, credit };
  });
  const filteredRows = rows.filter((row) => {
    const fullName = `${row.firstName} ${row.lastName}`.toLocaleLowerCase("tr-TR");
    if (q && !fullName.includes(q.toLocaleLowerCase("tr-TR"))) return false;
    if (balanceFilter === "DEBT") return row.remaining.greaterThan(0);
    if (balanceFilter === "CREDIT") return row.credit.greaterThan(0);
    if (balanceFilter === "ZERO") return row.remaining.equals(0) && row.credit.equals(0);
    return true;
  }).sort((left, right) => {
    const multiplier = direction === "asc" ? 1 : -1;
    if (sort === "student") return multiplier * `${left.firstName} ${left.lastName}`.localeCompare(`${right.firstName} ${right.lastName}`, "tr");
    return multiplier * left[sort].comparedTo(right[sort]);
  });
  const filteredPayments = paymentEntries.filter((entry) => {
    const fullName = `${entry.student.firstName} ${entry.student.lastName}`.toLocaleLowerCase("tr-TR");
    return !q || fullName.includes(q.toLocaleLowerCase("tr-TR"));
  });
  const totals = rows.reduce((sum, row) => ({ expected: sum.expected.plus(row.expected), paid: sum.paid.plus(row.paid), remaining: sum.remaining.plus(row.remaining), credit: sum.credit.plus(row.credit) }), { expected: new Prisma.Decimal(0), paid: new Prisma.Decimal(0), remaining: new Prisma.Decimal(0), credit: new Prisma.Decimal(0) });
  const monthlyCollected = paymentEntries.reduce((sum, entry) => sum.plus(entry.amount), new Prisma.Decimal(0));
  const today = new Date().toISOString().slice(0, 10);
  const paymentDate = today.slice(0, 7) === month ? today : `${month}-01`;
  const query = { q, balance: balanceFilter, month };

  return <div className="space-y-6">
    <PageHeader title="Tahsilatlar" description="Hesap yalnızca aktif ders kayıtlarından oluşur. Ödeme bekleyenler üstte; gerçekleşen ödemeler yalnızca alttaki “Ayın tahsilat kayıtları” bölümünde listelenir." actions={user.role === "ADMIN" ? <div className="flex flex-wrap gap-2"><BulkMonthlyChargeDialog month={month} /><AttendanceCarryoverDialog month={month} /></div> : undefined} />
    <Card><CardContent className="pt-6">
      <form className="mb-5 grid gap-3 sm:grid-cols-[auto_160px_1fr_180px_auto] sm:items-end">
        <Button variant="outline" render={<Link href={{ pathname: "/tahsilatlar", query: { ...query, month: shiftMonth(month, -1) } }} />}>Önceki ay</Button>
        <div className="space-y-2"><label htmlFor="collection-month" className="text-sm font-medium">Ay</label><Input id="collection-month" name="month" type="month" defaultValue={month} /></div>
        <div className="space-y-2"><label htmlFor="collection-search" className="text-sm font-medium">Öğrenci ara</label><Input id="collection-search" name="q" defaultValue={q} /></div>
        <div className="space-y-2"><label htmlFor="balance-filter" className="text-sm font-medium">Gösterilecek kişiler</label><select id="balance-filter" name="balance" defaultValue={balanceFilter} className="h-8 w-full rounded-lg border bg-transparent px-2 text-sm"><option value="DEBT">Ödeme bekleyen</option><option value="ALL">Tümü</option><option value="CREDIT">Fazla ödemeli</option><option value="ZERO">Bakiyesi sıfır</option></select></div>
        <Button type="submit">Göster</Button>
      </form>
      <div className="grid gap-3 rounded-lg border p-4 sm:grid-cols-4">
        <div><p className="text-sm text-muted-foreground">Aylık beklenen</p><p className="text-lg font-semibold">{formatMoney(totals.expected)}</p></div>
        <div><p className="text-sm text-muted-foreground">Toplam tahsilat · {month}</p><p className="text-lg font-semibold text-emerald-700">{formatMoney(monthlyCollected)}</p></div>
        <div><p className="text-sm text-muted-foreground">Kalan borç</p><p className="text-lg font-semibold text-destructive">{formatMoney(totals.remaining)}</p></div>
        <div><p className="text-sm text-muted-foreground">Fazla ödeme</p><p className="text-lg font-semibold text-emerald-700">{formatMoney(totals.credit)}</p></div>
      </div>
    </CardContent></Card>
    <Card><CardHeader><CardTitle>{balanceFilter === "DEBT" ? "Ödeme bekleyen öğrenciler" : "Aylık öğrenci özeti"}</CardTitle></CardHeader><CardContent>
      <Table><TableHeader><TableRow>{[["student", "Öğrenci ve tarihler"], ["expected", "Aylık beklenen"], ["paid", "Aylık ödenen"], ["remaining", "Durum"]].map(([value, label]) => <TableHead key={value} className={value === "student" ? undefined : "text-right"}><TableSortLink href={{ pathname: "/tahsilatlar", query: { ...query, sort: value, direction: sort === value && direction === "asc" ? "desc" : "asc" } }} active={sort === value} direction={direction}>{label}</TableSortLink></TableHead>)}<TableHead className="text-right">İşlem</TableHead></TableRow></TableHeader>
        <TableBody>{filteredRows.map((row) => <TableRow key={row.id}>
          <TableCell><Link className="font-medium hover:underline" href={`/ogrenciler/${row.id}`}>{row.firstName} {row.lastName}</Link><div className="mt-1 space-y-0.5 text-xs text-muted-foreground">{row.enrollments.map((enrollment) => <p key={enrollment.course.name}>Kayıt · {enrollment.course.name}: {formatDate(enrollment.enrollmentDate)}</p>)}{row.charge?.carryoverLines.filter((line) => line.enrollment.status === "ACTIVE").map((line) => { const paidAmount = line.paymentAllocations.reduce((sum, allocation) => sum.plus(allocation.amount), new Prisma.Decimal(0)); const remainingAmount = Prisma.Decimal.max(new Prisma.Decimal(0), line.amount.minus(paidAmount)); return <p key={line.id} className={remainingAmount.equals(0) ? "text-emerald-700" : "text-amber-700"}>Devreden · {line.enrollment.course.name}: {line.sourceMonth.toISOString().slice(0, 7)} · {line.lessonCount} ders × {formatMoney(line.unitAmount)} = {formatMoney(line.amount)} · {remainingAmount.equals(0) ? "Ödendi" : paidAmount.greaterThan(0) ? `Ödenen ${formatMoney(paidAmount)} · Kalan ${formatMoney(remainingAmount)}` : `Kalan ${formatMoney(remainingAmount)}`}</p>; })}{row.paymentEntriesForMonth.length ? row.paymentEntriesForMonth.map((entry) => <p key={entry.id}>Ödeme · {formatDate(entry.occurredOn)}: {formatMoney(entry.amount)}</p>) : <p>Ödeme · Bu ay kayıt yok</p>}</div>{!row.expectedConfigured ? <p className="text-xs text-amber-700">Aktif ders ücreti tanımlı değil; borç hesaplanmadı.</p> : null}{row.directPaid.greaterThan(0) ? <p className="text-xs text-muted-foreground">Tahakkuksuz ödeme: {formatMoney(row.directPaid)}</p> : null}{row.credit.greaterThan(0) ? <p className="text-xs text-emerald-700">Fazla ödeme: {formatMoney(row.credit)}</p> : null}</TableCell>
          <TableCell className="text-right">{row.expectedConfigured ? formatMoney(row.expected) : "—"}</TableCell><TableCell className="text-right text-emerald-700">{formatMoney(row.paid)}</TableCell><TableCell className={row.remaining.greaterThan(0) ? "text-right font-medium text-destructive" : "text-right font-medium text-emerald-700"}>{!row.expectedConfigured ? "—" : row.remaining.greaterThan(0) ? `Kalan ${formatMoney(row.remaining)}` : "Ödendi"}</TableCell>
          <TableCell className="text-right">{canMutateOperations(user.role) ? <MonthlyPaymentDialog courses={row.enrollments.map(({ id, course }) => ({ id, name: course.name }))} studentId={row.id} studentName={`${row.firstName} ${row.lastName}`} month={month} today={paymentDate} /> : null}</TableCell>
        </TableRow>)}</TableBody></Table>
      {!filteredRows.length ? <p className="py-8 text-center text-sm text-muted-foreground">Seçilen ay ve filtrelere uygun aktif öğrenci bulunamadı.</p> : null}
    </CardContent></Card>
    <Card><CardHeader><CardTitle>Ayın tahsilat kayıtları</CardTitle></CardHeader><CardContent>
      <Table><TableHeader><TableRow><TableHead>Öğrenci</TableHead><TableHead>Ödeme tarihi</TableHead><TableHead>İlgili ay</TableHead><TableHead className="text-right">Tutar</TableHead><TableHead className="text-right">İşlem</TableHead></TableRow></TableHeader>
        <TableBody>{filteredPayments.map((entry) => <TableRow key={entry.id}>
          <TableCell><Link className="font-medium hover:underline" href={`/ogrenciler/${entry.student.id}`}>{entry.student.firstName} {entry.student.lastName}</Link>
            <p className="text-xs text-muted-foreground">{entry.enrollment?.course.name ?? "Aylık ders ödemesi"}</p>
          </TableCell>
          <TableCell>{formatDate(entry.occurredOn)}</TableCell><TableCell>{entry.monthlyCharge?.billingMonth.toISOString().slice(0, 7) ?? entry.occurredOn.toISOString().slice(0, 7)}</TableCell><TableCell className={entry.amount.greaterThanOrEqualTo(0) ? "text-right font-medium text-emerald-700" : "text-right font-medium text-destructive"}>{formatMoney(entry.amount)}</TableCell>
          <TableCell className="text-right">{user.role === "ADMIN" && entry.amount.greaterThan(0) ? (
            <PaymentActionsDialog entryId={entry.id} studentId={entry.studentId} amount={entry.amount.toString()}
              paidOn={entry.occurredOn.toISOString().slice(0, 10)} enrollmentId={entry.enrollmentId}
              courses={entry.student.enrollments.map(({ id, course }) => ({ id, name: `${course.name} · ${course.academicYear.displayName}` }))} />
          ) : entry.amount.lessThan(0) ? <span className="text-muted-foreground">İptal kaydı</span> : "—"}</TableCell>
        </TableRow>)}</TableBody></Table>
      {!filteredPayments.length ? <p className="py-8 text-center text-sm text-muted-foreground">Bu ay için tahsilat kaydı yok.</p> : null}
    </CardContent></Card>
  </div>;
}
