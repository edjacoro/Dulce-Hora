import assert from "node:assert/strict";
import test from "node:test";
import { ticketsPerOperatingHour, type BusinessHoursDay } from "../src/app/businessHours.ts";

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
