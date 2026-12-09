import { notFound } from "next/navigation";
import { AcademyType, Prisma } from "@prisma/client";
import {
  AcademyEnrollmentDialog,
  AcademyEnrollmentEditDialog,
  AcademyEnrollmentRemoveDialog,
  AcademyPaymentDialog,
} from "@/components/academy-enrollment-dialog";
import { PageHeader } from "@/components/page-header";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { canMutateOperations, getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { formatDate, formatMoney } from "@/lib/format";

export const dynamic = "force-dynamic";

const academyBySlug = {
  ilkokul: { type: "PRIMARY" as AcademyType, name: "İlkokul Akademi" },
  ortaokul: { type: "MIDDLE" as AcademyType, name: "Ortaokul Akademi" },
  lise: { type: "HIGH" as AcademyType, name: "Lise Akademi" },
};

type PaymentStatus = "ALL" | "UNPAID" | "PAID";

export default async function AcademyPage({ params, searchParams }: { params: Promise<{ academy: string }>; searchParams: Promise<{ month?: string | string[]; paymentStatus?: string | string[] }> }) {
  const academy = academyBySlug[(await params).academy as keyof typeof academyBySlug];
  if (!academy) notFound();
  const query = await searchParams;
  const requestedMonth = query.month;
  const requestedPaymentStatus = query.paymentStatus;
  const currentMonth = new Date().toISOString().slice(0, 7);
  const selectedMonth = typeof requestedMonth === "string" && /^\d{4}-(0[1-9]|1[0-2])$/.test(requestedMonth) ? requestedMonth : currentMonth;
  const paymentStatus: PaymentStatus = requestedPaymentStatus === "PAID" || requestedPaymentStatus === "ALL"
    ? requestedPaymentStatus
    : "UNPAID";
  const monthStart = new Date(`${selectedMonth}-01T00:00:00.000Z`);
  const nextMonthStart = new Date(Date.UTC(monthStart.getUTCFullYear(), monthStart.getUTCMonth() + 1, 1));
  const monthLabel = new Intl.DateTimeFormat("tr-TR", { month: "long", year: "numeric", timeZone: "UTC" }).format(monthStart);
  const user = await getCurrentUser();
  const enrollments = await db.academyEnrollment.findMany({
    where: { academy: academy.type, isActive: true },
    include: { student: { include: { guardians: true } }, payments: { orderBy: { paidOn: "desc" } } },
    orderBy: [{ student: { firstName: "asc" } }, { student: { lastName: "asc" } }],
  });
  const rows = enrollments.map((enrollment) => {
    const paid = enrollment.payments.reduce((total, payment) => total.plus(payment.amount), new Prisma.Decimal(0));
    const monthlyPaid = enrollment.payments
      .filter((payment) => payment.paidOn >= monthStart && payment.paidOn < nextMonthStart)
      .reduce((total, payment) => total.plus(payment.amount), new Prisma.Decimal(0));
    return { ...enrollment, paid, monthlyPaid, remaining: Prisma.Decimal.max(new Prisma.Decimal(0), enrollment.feeAmount.minus(paid)) };
  });
  const totals = rows.reduce(
    (total, row) => ({ fee: total.fee.plus(row.feeAmount), paid: total.paid.plus(row.paid), monthlyPaid: total.monthlyPaid.plus(row.monthlyPaid), remaining: total.remaining.plus(row.remaining) }),
    { fee: new Prisma.Decimal(0), paid: new Prisma.Decimal(0), monthlyPaid: new Prisma.Decimal(0), remaining: new Prisma.Decimal(0) },
  );
  const unpaidThisMonth = rows.filter((row) => row.monthlyPaid.equals(0));
  const filteredRows = rows.filter((row) => {
    if (paymentStatus === "UNPAID") return row.monthlyPaid.equals(0);
    if (paymentStatus === "PAID") return row.monthlyPaid.greaterThan(0);
    return true;
  });
  return <div className="space-y-6">
    <PageHeader title={academy.name} description="Seçilen ayda ödeme yapmayan öğrencileri ve ay bazlı tahsilatları takip edin." actions={canMutateOperations(user.role) ? <AcademyEnrollmentDialog academy={academy.type} academyName={academy.name} /> : undefined} />
    <Card><CardContent className="flex flex-wrap items-end justify-between gap-3 pt-6"><div><p className="text-sm font-medium">Tahsilat ayı</p><p className="text-sm text-muted-foreground">Ödeme durumunu seçilen aya göre filtreleyin.</p></div><form className="flex flex-wrap items-end gap-2"><label className="grid gap-1 text-sm font-medium" htmlFor="payment-month">Ay<input id="payment-month" className="h-9 rounded-md border bg-background px-3 text-sm" type="month" name="month" defaultValue={selectedMonth} /></label><label className="grid gap-1 text-sm font-medium" htmlFor="payment-status">Ödeme durumu<select id="payment-status" name="paymentStatus" defaultValue={paymentStatus} className="h-9 rounded-md border bg-background px-3 text-sm"><option value="UNPAID">Ödeme yapmayanlar</option><option value="PAID">Ödeme yapanlar</option><option value="ALL">Tümü</option></select></label><button className="h-9 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground" type="submit">Göster</button></form></CardContent></Card>
    <div className="grid gap-3 sm:grid-cols-4">
      <Summary label="Toplam kayıt ücreti" value={formatMoney(totals.fee)} />
      <Summary label={`${monthLabel} tahsilatı`} value={formatMoney(totals.monthlyPaid)} tone="text-emerald-700" />
      <Summary label={`${monthLabel} ödeme yapmayan`} value={`${unpaidThisMonth.length} öğrenci`} tone={unpaidThisMonth.length ? "text-destructive" : "text-emerald-700"} />
      <Summary label="Tahsil edilen" value={formatMoney(totals.paid)} tone="text-emerald-700" />
    </div>
    <Card><CardHeader><CardTitle>{paymentStatus === "UNPAID" ? "Ödeme yapmayan öğrenciler" : paymentStatus === "PAID" ? "Ödeme yapan öğrenciler" : "Tüm öğrenciler"} · {monthLabel}</CardTitle></CardHeader><CardContent><Table><TableHeader><TableRow><TableHead>Öğrenci</TableHead><TableHead>Veli</TableHead><TableHead>Sınıf</TableHead><TableHead className="text-right">Akademi ücreti</TableHead><TableHead className="text-right">Seçilen ay ödenen</TableHead><TableHead className="text-right">Toplam ödenen</TableHead><TableHead className="text-right">Kalan</TableHead><TableHead>Son ödeme</TableHead><TableHead className="text-right">İşlem</TableHead></TableRow></TableHeader><TableBody>{filteredRows.map((row) => {
      const guardian = row.student.guardians[0];
      const latestPayment = row.payments[0];
      const studentName = `${row.student.firstName} ${row.student.lastName}`;
      return <TableRow key={row.id}><TableCell><p className="font-medium">{studentName}</p>{row.student.phone ? <p className="text-xs text-muted-foreground">{row.student.phone}</p> : null}</TableCell><TableCell>{guardian ? <><p>{guardian.firstName} {guardian.lastName}</p><p className="text-xs text-muted-foreground">{guardian.relationship} · {guardian.phone}</p></> : <Badge variant="outline">Veli yok</Badge>}</TableCell><TableCell>{row.student.classLevel ?? "—"}</TableCell><TableCell className="text-right">{formatMoney(row.feeAmount)}</TableCell><TableCell className={row.monthlyPaid.greaterThan(0) ? "text-right font-medium text-emerald-700" : "text-right text-muted-foreground"}>{formatMoney(row.monthlyPaid)}</TableCell><TableCell className="text-right text-emerald-700">{formatMoney(row.paid)}</TableCell><TableCell className={row.remaining.greaterThan(0) ? "text-right font-medium text-destructive" : "text-right"}>{formatMoney(row.remaining)}</TableCell><TableCell>{latestPayment ? <>{formatDate(latestPayment.paidOn)}<p className="text-xs text-muted-foreground">{formatMoney(latestPayment.amount)}</p></> : "—"}</TableCell><TableCell className="text-right">{canMutateOperations(user.role) ? <div className="flex flex-wrap justify-end gap-2"><AcademyEnrollmentEditDialog academy={academy.type} academyName={academy.name} enrollmentId={row.id} student={row.student} guardian={guardian ?? null} feeAmount={row.feeAmount.toFixed(2)} /><AcademyPaymentDialog enrollmentId={row.id} studentName={studentName} />{user.role === "ADMIN" ? <AcademyEnrollmentRemoveDialog enrollmentId={row.id} studentName={studentName} /> : null}</div> : "—"}</TableCell></TableRow>;
    })}</TableBody></Table>{!filteredRows.length ? <p className="py-8 text-center text-sm text-muted-foreground">Seçilen ay ve ödeme durumuna uygun öğrenci yok.</p> : null}</CardContent></Card>
  </div>;
}

function Summary({ label, value, tone }: { label: string; value: string; tone?: string }) {
  return <Card><CardContent className="pt-6"><p className="text-sm text-muted-foreground">{label}</p><p className={`text-lg font-semibold ${tone ?? ""}`}>{value}</p></CardContent></Card>;
}
