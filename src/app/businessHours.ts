import type { ScheduleResponse } from "./api";

export type BusinessHoursDay = ScheduleResponse["businessHours"][number];

export function ticketsPerOperatingHour(
  date: string,
  tickets: number,
  hours: BusinessHoursDay | undefined,
  now = new Date()
): number | null {
  if (!hours) return null;
  if (!hours.active || !hours.openTime || !hours.closeTime) return 0;

  const today = argentinaDate(now);
  if (date > today) return 0;
  const open = minutes(hours.openTime);
  const close = minutes(hours.closeTime);
  const elapsedMinutes = date < today
    ? close - open
    : Math.min(close, Math.max(open, argentinaMinutes(now))) - open;
  return elapsedMinutes > 0 ? tickets / (elapsedMinutes / 60) : 0;
}

function argentinaDate(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric", month: "2-digit", day: "2-digit"
  }).formatToParts(now);
  const get = (type: string) => parts.find((part) => part.type === type)?.value ?? "";
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function argentinaMinutes(now: Date) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Argentina/Buenos_Aires",
    hour: "2-digit", minute: "2-digit", hour12: false
  }).formatToParts(now);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return (get("hour") % 24) * 60 + get("minute");
}

function minutes(value: string) {
  const [hour, minute] = value.split(":").map(Number);
  return hour * 60 + minute;
}
