import { Label } from "@/components/ui/label";

export type PaymentCourse = { id: string; name: string };

export function PaymentCourseField({
  id, courses, enrollmentId,
}: {
  id: string;
  courses: PaymentCourse[];
  enrollmentId?: string | null;
}) {
  const isNew = enrollmentId === undefined;
  const selected = isNew && courses.length === 1 ? courses[0].id : enrollmentId;
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Ödemenin ait olduğu ders</Label>
      <select id={id} name="enrollmentId" className="w-full" required
        defaultValue={selected ?? (isNew && courses.length ? "" : "unassigned")}>
        <option disabled value="">Ders seçin</option>
        {courses.map((course) => <option key={course.id} value={course.id}>{course.name}</option>)}
        <option value="unassigned">Ders belirtilmedi</option>
      </select>
      <p className="text-xs text-muted-foreground">
        {isNew
          ? "Birden fazla ders için ödeme aldıysanız her dersin tutarını ayrı girin."
          : "Ders seçimi, devreden borçlara ayrılan tutar dışında kalan ödemeyi sınıflandırır."}
      </p>
    </div>
  );
}
