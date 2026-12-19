import assert from "node:assert/strict";
import test from "node:test";
import { ticketsPerOperatingHour, type BusinessHoursDay } from "../src/app/businessHours.ts";
import { shiftsAfterClosing } from "../src/app/scheduleAlerts.ts";
import type { ScheduleShift } from "../src/app/api.ts";

const hours: BusinessHoursDay = {
  date: "2026-12-09", weekday: "Miercoles", openTime: "09:00", closeTime: "13:00", active: true, isException: true
};

test("tickets por hora usa la excepcion completa en dias pasados", () => {
  assert.equal(ticketsPerOperatingHour("2026-12-09", 40, hours, new Date("2026-12-11T12:00:00Z")), 10);
});

test("tickets por hora usa solo horas transcurridas durante el dia", () => {
  assert.equal(ticketsPerOperatingHour("2026-12-09", 20, hours, new Date("2026-12-09T13:00:00Z")), 20);
  assert.equal(ticketsPerOperatingHour("2026-12-09", 20, hours, new Date("2026-12-09T10:00:00Z")), 0);
});

test("sin horario cargado y local cerrado no inventa divisor", () => {
  assert.equal(ticketsPerOperatingHour("2026-12-09", 10, undefined), null);
  assert.equal(ticketsPerOperatingHour("2026-12-09", 10, { ...hours, active: false, openTime: null, closeTime: null }), 0);
});

test("alerta solo los turnos que terminan despues del cierre especial", () => {
  const shift = (id: string, startTime: string, endTime: string): ScheduleShift => ({
    id, date: hours.date, weekday: hours.weekday, startTime, endTime, breakMinutes: 0,
    hours: 4, isHoliday: false, holidayName: null, isAbsence: false, notes: null,
    source: "manual", employeeId: id, employeeName: id, employeeColor: "#000000", hourlyCost: 0, estimatedCost: 0
  });
  const shifts = [shift("salida temprana", "07:00", "12:00"), shift("hasta cierre", "09:00", "13:00"),
    shift("fuera de hora", "10:00", "15:30"), { ...shift("otro dia", "10:00", "16:00"), date: "2026-12-10" },
    { ...shift("ausencia", "10:00", "18:00"), isAbsence: true }];
  assert.deepEqual(shiftsAfterClosing(shifts, hours).map((row) => row.id), ["fuera de hora"]);
  assert.equal(shiftsAfterClosing(shifts, { ...hours, closeTime: "16:00" }).length, 0);
  assert.equal(shiftsAfterClosing(shifts, { ...hours, active: false, closeTime: null }).length, 3);
});
