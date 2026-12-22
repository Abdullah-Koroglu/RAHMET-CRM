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
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>Ödemenin ait olduğu ders</Label>
      <select id={id} name="enrollmentId" className="w-full" required
        defaultValue={enrollmentId ?? "unassigned"}>
        <option value="unassigned">Aylık ücretlere göre otomatik dağıt</option>
        {courses.map((course) => <option key={course.id} value={course.id}>{course.name}</option>)}
      </select>
      <p className="text-xs text-muted-foreground">
        {isNew
          ? "Toplu ödemeyi tek seferde girin. Yalnızca belirli bir ders için ödeme aldıysanız o dersi seçebilirsiniz."
          : "Devreden borçlara ayrılan tutar korunur. Kalan tutar otomatik dağıtılır veya seçtiğiniz derse yazılır."}
      </p>
    </div>
  );
}
