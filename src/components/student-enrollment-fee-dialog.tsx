"use client";

import { useState } from "react";
import { updateEnrollmentFee } from "@/app/actions";
import { ActionForm } from "@/components/action-form";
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

export function StudentEnrollmentFeeDialog({
  enrollmentId,
  courseName,
  currentAmount,
  standardAmount,
  standardLabel,
}: {
  enrollmentId: string;
  courseName: string;
  currentAmount: string;
  standardAmount: string;
  standardLabel: string;
}) {
  const [amount, setAmount] = useState(currentAmount);
  const inputId = `enrollment-fee-${enrollmentId}`;

  return (
    <Dialog>
      <DialogTrigger render={<Button size="sm" variant="outline" aria-label={`${courseName} indirimini düzenle`} />}>
        İndirim
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>İndirimli aylık ücret</DialogTitle>
          <DialogDescription>
            {courseName} dersinin standart aylık ücreti {standardLabel}. Bu öğrencinin aylık
            ödeyeceği tutarı girin.
          </DialogDescription>
        </DialogHeader>
        <ActionForm action={updateEnrollmentFee} className="space-y-4">
          <input type="hidden" name="enrollmentId" value={enrollmentId} />
          <div className="space-y-2">
            <Label htmlFor={inputId}>İndirimli aylık ücret (TL)</Label>
            <Input
              id={inputId}
              name="amount"
              type="number"
              min="0"
              max={standardAmount}
              step="0.01"
              value={amount}
              onChange={(event) => setAmount(event.target.value)}
              required
            />
          </div>
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => setAmount(standardAmount)}>
              Standart ücreti kullan
            </Button>
            <Button type="submit">Ücreti kaydet</Button>
          </div>
        </ActionForm>
      </DialogContent>
    </Dialog>
  );
}
