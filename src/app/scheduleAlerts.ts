import type { ScheduleResponse, ScheduleShift } from "./api";

type BusinessHours = ScheduleResponse["businessHours"][number];

export function shiftsAfterClosing(
  shifts: ScheduleShift[],
  hours: Pick<BusinessHours, "date" | "active" | "closeTime">
) {
  return shifts.filter((shift) => {
    if (shift.date !== hours.date || shift.isAbsence || !shift.startTime || !shift.endTime) return false;
    if (!hours.active) return true;
    if (!hours.closeTime) return false;
    return shift.endTime <= shift.startTime || shift.endTime > hours.closeTime;
  });
}
