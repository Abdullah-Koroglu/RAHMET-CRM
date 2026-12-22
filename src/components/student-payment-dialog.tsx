"use client";

import { useState, type FormEvent } from "react";
import { recordStudentPayment } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
import { PaymentCourseField, type PaymentCourse } from "@/components/payment-course-field";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

export function StudentPaymentDialog({
  courses,
  studentId,
  studentName,
  currentMonth,
}: {
  studentId: string;
  studentName: string;
  currentMonth: string;
  courses: PaymentCourse[];
}) {
  const [paidOn, setPaidOn] = useState(`${currentMonth}-01`);
  const renewPaymentRequestId = (event: FormEvent<HTMLFormElement>) => {
    const field = event.currentTarget.elements.namedItem("paymentRequestId");
    if (field instanceof HTMLInputElement) field.value = crypto.randomUUID();
  };

  return (
    <Dialog>
      <DialogTrigger render={<Button className="w-full" />}>
        Ödeme gir
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Ödeme gir</DialogTitle>
          <DialogDescription>
            {studentName} için ödeme, seçilen tarihin ait olduğu ayın tahakkukuna
            otomatik bağlanır. Devreden ders borcuna mahsup etmek için aşağıdaki seçeneği işaretleyin.
          </DialogDescription>
        </DialogHeader>
        <ActionForm action={recordStudentPayment} className="space-y-3" onSubmit={renewPaymentRequestId}>
            <input type="hidden" name="studentId" value={studentId} />
            <input type="hidden" name="paymentRequestId" defaultValue={crypto.randomUUID()} />
            <input type="hidden" name="month" value={paidOn.slice(0, 7)} />
            <PaymentCourseField id={`student-course-${studentId}`} courses={courses} />
            <div className="space-y-2">
              <Label htmlFor={`student-payment-amount-${studentId}`}>Tutar (TL)</Label>
              <Input id={`student-payment-amount-${studentId}`} name="amount" type="number" min="0.01" step="0.01" inputMode="decimal" required />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`student-payment-date-${studentId}`}>Ödeme tarihi</Label>
              <Input
                id={`student-payment-date-${studentId}`}
                name="paidOn"
                type="date"
                value={paidOn}
                onChange={(event) => setPaidOn(event.target.value)}
                required
              />
              <p className="text-xs text-muted-foreground">
                Ödeme tarihi, tahakkukun hangi aya ekleneceğini belirler.
              </p>
            </div>
            <div className="space-y-2">
              <Label htmlFor={`student-payment-note-${studentId}`}>Açıklama</Label>
              <Textarea id={`student-payment-note-${studentId}`} name="note" maxLength={500} rows={3} placeholder="Ödeme açıklaması" />
            </div>
            <label className="flex items-start gap-2 rounded-lg border p-3 text-sm">
              <input name="applyToCarryover" type="checkbox" className="mt-0.5" />
              <span>Bu ödeme devreden ders borcuna mahsup edilsin. İşaretlenmezse yalnızca seçili ayın normal ders ücretine sayılır.</span>
            </label>
            <Button type="submit" className="w-full">
              Ödemeyi kaydet
            </Button>
          </ActionForm>
      </DialogContent>
    </Dialog>
  );
}
