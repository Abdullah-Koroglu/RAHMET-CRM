import Link from "next/link";
import { Prisma } from "@prisma/client";
import { BookOpen, ChevronLeft, ChevronRight, GraduationCap, UsersRound } from "lucide-react";
import { PageHeader } from "@/components/page-header";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { getCurrentUser } from "@/lib/auth";
import { db } from "@/lib/db";
import { formatMoney } from "@/lib/format";
import { academies, annualIncome, courseIncome, reportPeriod } from "@/lib/income";
import { single } from "@/lib/query";

export const dynamic = "force-dynamic";

const monthName = new Intl.DateTimeFormat("tr-TR", { month: "long", timeZone: "UTC" });
const eventDate = new Intl.DateTimeFormat("tr-TR", { dateStyle: "medium", timeZone: "UTC" });
const course = { select: { id: true, course: { select: { name: true } } } };
const columns = [
  { key: "lessons", name: "Hafta içi dersler" },
  { key: "workshops", name: "Atölyeler" },
  ...academies,
  { key: "total", name: "Toplam" },
] as const;

async function loadReport(period: ReturnType<typeof reportPeriod>) {
  const { start, end, yearRange } = period;
  const payments = { entryType: "PAYMENT", occurredOn: { gte: start, lt: end } } as const;
  const dailyLessons = db.studentAccountEntry.groupBy({
    by: ["occurredOn"],
    where: { entryType: "PAYMENT", occurredOn: yearRange },
    _sum: { amount: true },
  });
  const [lessons, workshops, academyPayments, students, laterCancellations] = await db.$transaction([
    dailyLessons,
    db.workshopPayment.findMany({
      where: { paidOn: yearRange },
      select: {
        paidOn: true, amount: true,
        registration: { select: { workshop: { select: { id: true, title: true, eventDate: true } } } },
      },
    }),
    db.academyPayment.findMany({
      where: { paidOn: yearRange },
      select: { paidOn: true, amount: true, enrollment: { select: { academy: true } } },
    }),
    db.student.findMany({
      where: { accountEntries: { some: payments } },
      select: {
        id: true, firstName: true, lastName: true,
        enrollments: {
          where: { enrollmentDate: { lt: end } },
          select: { ...course.select, agreedFeeAmount: true, status: true },
        },
        accountEntries: {
          where: payments,
          select: {
            amount: true, enrollment: course,
            carryoverAllocations: { select: {
              amount: true, carryoverLine: { select: { enrollment: course } },
            } },
          },
        },
      },
      orderBy: [{ firstName: "asc" }, { lastName: "asc" }],
    }),
    db.auditLog.findMany({
      where: {
        action: { in: ["ENROLLMENT_CANCELLED", "STUDENT_ENROLLMENT_CANCELLED", "CONVERTED_PRE_REGISTRATION_CANCELLED"] },
        createdAt: { gte: new Date(`${end.toISOString().slice(0, 10)}T00:00:00+03:00`) },
      },
      select: { action: true, entityId: true, metadata: true },
    }),
  ], { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  const cancelledLater = new Set(laterCancellations.map(({ action, entityId, metadata }) => {
    if (action !== "CONVERTED_PRE_REGISTRATION_CANCELLED") return entityId;
    return metadata && typeof metadata === "object" && !Array.isArray(metadata)
      ? metadata.enrollmentId : null;
  }));
  return {
    ...annualIncome(lessons, workshops, academyPayments, start.getUTCMonth()),
    ...courseIncome(students.map((student) => ({
      ...student,
      enrollments: student.enrollments.filter((e) =>
        student.enrollments.length === 1 || e.status === "ACTIVE" || cancelledLater.has(e.id)),
    }))),
  };
}

function IncomeLine({ children, amount }: { children: React.ReactNode; amount: Prisma.Decimal }) {
  return (
    <div className="flex items-baseline justify-between gap-3 py-3">
      <div className="min-w-0 break-words">{children}</div>
      <span className="shrink-0 font-medium tabular-nums">{formatMoney(amount)}</span>
    </div>
  );
}

function IncomeGroup({ title, amount, icon: Icon, children }: {
  title: string; amount: Prisma.Decimal; icon: typeof BookOpen; children: React.ReactNode;
}) {
  return (
    <Card className="gap-0">
      <CardHeader className="pb-3">
        <CardTitle className="flex items-center gap-2"><Icon className="size-4" aria-hidden />{title}</CardTitle>
        <p className="text-xl font-semibold tabular-nums">{formatMoney(amount)}</p>
      </CardHeader>
      <CardContent className="divide-y border-t">{children}</CardContent>
    </Card>
  );
}

export default async function IncomePage({ searchParams }: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await getCurrentUser();
  const period = reportPeriod(single((await searchParams).month));
  const { month, start, year } = period;
  const { months, yearTotal, events, courses, unassigned, unassignedTotal } = await loadReport(period);
  const index = start.getUTCMonth();
  const selected = months[index];
  const academicTotal = selected.PRIMARY.plus(selected.MIDDLE).plus(selected.HIGH);
  const monthDate = (i: number) => new Date(Date.UTC(year, i, 1));
  const href = (i: number) => `/gelirler?month=${monthDate(i).toISOString().slice(0, 7)}`;
  const empty = <p className="pt-4 text-muted-foreground">Bu ay tahsilat yok.</p>;

  return (
    <div className="space-y-6">
      <PageHeader title="Aylık gelirler" description="Gelirler ödeme tarihine göre hesaplanır. İptaller düşülür, beklenen ücretler toplama katılmaz." />
      <div id="ay-ozeti" className="flex scroll-mt-6 flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="text-sm font-medium text-muted-foreground">{monthName.format(start)} {year} · Toplam gelir</h2>
          <p className="text-3xl font-semibold tracking-tight text-emerald-700 tabular-nums">{formatMoney(selected.total)}</p>
        </div>
        <form key={month} className="flex flex-wrap items-center gap-2">
          <Button variant="outline" size="icon" aria-label="Önceki ay" render={<Link href={href(index - 1)} />}><ChevronLeft /></Button>
          <Input aria-label="Gelir ayı" name="month" type="month" required defaultValue={month} className="w-40" />
          <Button variant="outline" size="icon" aria-label="Sonraki ay" render={<Link href={href(index + 1)} />}><ChevronRight /></Button>
          <Button type="submit">Göster</Button>
        </form>
      </div>
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <IncomeGroup title="Hafta içi dersler" amount={selected.lessons} icon={BookOpen}>
          {courses.map((row) => (
            <details key={row.name} className="py-3">
              <summary className="cursor-pointer">
                <span className="float-right ml-2 font-medium tabular-nums">{formatMoney(row.amount)}</span>
                {row.name}
              </summary>
              <div className="mt-2 divide-y pl-4 text-xs text-muted-foreground">
                {row.students.map((student) => (
                  <IncomeLine key={student.id} amount={student.amount}>
                    <Link className="hover:underline" href={`/ogrenciler/${student.id}?entryType=PAYMENT#hareketler`}>{student.name}</Link>
                  </IncomeLine>
                ))}
              </div>
            </details>
          ))}
          {!courses.length && !unassigned.length ? empty : null}
          {unassigned.length ? (
            <details className="py-3">
              <summary className="cursor-pointer font-medium text-amber-800">
                Derslere dağıtılmayan ({unassigned.length}) · {formatMoney(unassignedTotal)}
              </summary>
              <p className="pt-2 text-xs text-muted-foreground">Yönetici, öğrenci kartındaki Hesap hareketleri bölümünden ödemeyi düzenleyip ders seçebilir.</p>
              {unassigned.map((row) => (
                <IncomeLine key={row.id} amount={row.amount}>
                  <Link className="underline underline-offset-4" href={`/ogrenciler/${row.id}?entryType=PAYMENT#hareketler`}>{row.name}</Link>
                  <p className="text-xs text-muted-foreground">{row.reason}</p>
                </IncomeLine>
              ))}
            </details>
          ) : null}
        </IncomeGroup>
        <IncomeGroup title="Atölyeler" amount={selected.workshops} icon={UsersRound}>
          {events.length ? events.map((event) => (
            <IncomeLine key={event.id} amount={event.amount}>
              <Link className="hover:underline" href={`/atolyeler/${event.id}`}>{event.title}</Link>
              <p className="text-xs text-muted-foreground">{eventDate.format(event.eventDate)}</p>
            </IncomeLine>
          )) : empty}
        </IncomeGroup>
        <IncomeGroup title="Akademiler" amount={academicTotal} icon={GraduationCap}>
          {academies.map(({ key, name, slug }) => (
            <IncomeLine key={key} amount={selected[key]}>
              <Link className="hover:underline" href={`/akademiler/${slug}?month=${month}&paymentStatus=ALL`}>{name}</Link>
            </IncomeLine>
          ))}
        </IncomeGroup>
      </div>
      <p className="text-sm text-muted-foreground">
        Öğrenci bazında tutarları görmek için ders adına tıklayın. Toplu ödemeler öğrenciye özel ücretlere göre dağıtılır. Kısmi ödemeler tek bir eşleşme varsa ilgili derslere yazılır. Dağıtılmayan tutarlar da hafta içi derslerin toplamına dahildir.
      </p>
      <Card>
        <CardHeader>
          <CardTitle>{year} yılı gelirleri</CardTitle>
          <p className="text-sm text-muted-foreground">Ayrıntılar için ay adına tıklayın.</p>
        </CardHeader>
        <CardContent>
          <Table className="tabular-nums">
            <TableHeader>
              <TableRow>
                <TableHead>Ay</TableHead>
                {columns.map(({ key, name }) => <TableHead key={key} className="text-right">{name}</TableHead>)}
              </TableRow>
            </TableHeader>
            <TableBody>
              {months.map((row, i) => (
                <TableRow key={i} className={i === index ? "bg-emerald-50 font-medium" : undefined}>
                  <TableCell>
                    <Link href={`${href(i)}#ay-ozeti`} aria-current={i === index ? "page" : undefined} className="underline underline-offset-4">
                      {monthName.format(monthDate(i))}
                    </Link>
                  </TableCell>
                  {columns.map(({ key }) => (
                    <TableCell key={key} className="text-right last:font-semibold">
                      {row[key].isZero() ? "—" : formatMoney(row[key])}
                    </TableCell>
                  ))}
                </TableRow>
              ))}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell>Yıllık toplam</TableCell>
                {columns.map(({ key }) => <TableCell key={key} className="text-right">{formatMoney(yearTotal[key])}</TableCell>)}
              </TableRow>
            </TableFooter>
          </Table>
        </CardContent>
      </Card>
    </div>
  );
}
