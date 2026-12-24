/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "node:http";
import test from "node:test";

test("turnos: alta, edicion, reasignacion, conflicto, auditoria y persistencia", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "dulce-hora-schedule-test-"));
  process.env.APP_ROOT = process.cwd();
  process.env.DATA_DIR = dataDir;
  process.env.DATABASE_URL = "";
  process.env.NETLIFY = "true";

  const [{ app, initializeServer }, { db }, { hashPassword }] = await Promise.all([
    import("../server/index.ts"),
    import("../server/db.ts"),
    import("../server/auth.ts")
  ]);
  await initializeServer();

  const organization = await db.query<{ id: string }>("select id from organizations order by created_at limit 1");
  assert.ok(organization.rows[0]?.id);
  const pendingBranch = await db.query<{ name: string; address: string; active: boolean }>(
    "select name, address, active from branches where organization_id = $1 and name = 'Nahuel Huapi'",
    [organization.rows[0].id]
  );
  assert.equal(pendingBranch.rows[0]?.address, "Nahuel Huapi 4240");
  assert.equal(pendingBranch.rows[0]?.active, false);

  const ownerId = randomUUID();
  const email = `schedule-owner-${randomUUID()}@example.com`;
  const password = "schedule-test-password";
  await db.query(
    `insert into users (id, organization_id, name, email, password_hash, role, active)
     values ($1, $2, 'Dueño de prueba', $3, $4, 'owner', true)`,
    [ownerId, organization.rows[0].id, email, await hashPassword(password)]
  );

  let server = await listen(app);
  let baseUrl = serverUrl(server);
  const login = await fetch(`${baseUrl}/api/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password })
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  assert.ok(cookie);

  const request = async (path: string, init: RequestInit = {}) => {
    const response = await fetch(`${baseUrl}${path}`, {
      ...init,
      headers: { "content-type": "application/json", cookie, ...init.headers }
    });
    const body = (await response.json()) as Record<string, any>;
    return { response, body };
  };

  const overview = await request("/api/dashboard/overview");
  assert.equal(overview.body.counts.branches, 1);

  try {
  const suffix = randomUUID().slice(0, 8);
  const employeeA = await request("/api/schedule/employees", {
    method: "POST",
    body: JSON.stringify({ name: `Empleado A ${suffix}`, active: true })
  });
  const employeeB = await request("/api/schedule/employees", {
    method: "POST",
    body: JSON.stringify({ name: `Empleado B ${suffix}`, active: true })
  });
  assert.equal(employeeA.response.status, 201);
  assert.equal(employeeB.response.status, 201);

  const date = addDays(todayArgentina(), 2);
  const month = date.slice(0, 7);
  const created = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify(shiftPayload(employeeA.body.id, date, "09:15", "12:45"))
  });
  assert.equal(created.response.status, 201);
  const shiftId = created.body.id as string;

  const scheduleAfterCreate = await request(`/api/schedule?month=${month}`);
  assert.equal(scheduleAfterCreate.response.status, 200);
  assert.equal(findShift(scheduleAfterCreate.body, shiftId).hours, 3.5);
  const businessDay = scheduleAfterCreate.body.businessHours.find((row: any) => row.date === date);
  assert.ok(businessDay);
  assert.equal(businessDay.openTime, weekdayNumber(date) === 0 ? "08:00" : "07:30");

  const originalHours = await request(`/api/schedule/business-hours?date=${date}`);
  assert.equal(originalHours.response.status, 200);
  assert.equal(originalHours.body.isException, false);
  const customHours = await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date, active: true, openTime: "09:15", closeTime: "13:45" })
  });
  assert.equal(customHours.response.status, 200);
  const updatedHours = await request(`/api/schedule/business-hours?date=${date}`);
  assert.equal(updatedHours.body.date, date);
  assert.equal(updatedHours.body.openTime, "09:15");
  assert.equal(updatedHours.body.closeTime, "13:45");
  assert.equal(updatedHours.body.isException, true);
  const scheduleWithCustomHours = await request(`/api/schedule?month=${month}`);
  assert.equal(scheduleWithCustomHours.body.businessHours.find((row: any) => row.date === date).closeTime, "13:45");
  const invalidHours = await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date, active: true, openTime: "14:00", closeTime: "13:00" })
  });
  assert.equal(invalidHours.response.status, 400);
  const closedHours = await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date, active: false, openTime: null, closeTime: null })
  });
  assert.equal(closedHours.response.status, 200);
  assert.equal((await request(`/api/schedule/business-hours?date=${date}`)).body.active, false);
  await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date, active: true, openTime: "09:15", closeTime: "13:45" })
  });

  const edited = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify({ id: shiftId, ...shiftPayload(employeeA.body.id, date, "09:45", "12:45") })
  });
  assert.equal(edited.response.status, 200);

  const moved = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify({ id: shiftId, ...shiftPayload(employeeA.body.id, date, "10:15", "13:15") })
  });
  assert.equal(moved.response.status, 200);

  const resized = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify({ id: shiftId, ...shiftPayload(employeeA.body.id, date, "10:15", "13:45") })
  });
  assert.equal(resized.response.status, 200);

  const reassigned = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify({ id: shiftId, ...shiftPayload(employeeB.body.id, date, "10:15", "13:45") })
  });
  assert.equal(reassigned.response.status, 200);

  const conflict = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify(shiftPayload(employeeB.body.id, date, "11:00", "12:00"))
  });
  assert.equal(conflict.response.status, 409);
  assert.match(String(conflict.body.error), /ya tiene un turno/);

  const simultaneousOtherEmployee = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify(shiftPayload(employeeA.body.id, date, "11:00", "12:00"))
  });
  assert.equal(simultaneousOtherEmployee.response.status, 201);

  const afterChanges = await request(`/api/schedule?month=${month}`);
  const persisted = findShift(afterChanges.body, shiftId);
  assert.equal(persisted.employeeId, employeeB.body.id);
  assert.equal(persisted.startTime, "10:15");
  assert.equal(persisted.endTime, "13:45");
  assert.equal(persisted.hours, 3.5);

  const audit = await request(`/api/schedule/changes?month=${month}`);
  assert.equal(audit.response.status, 200);
  const operations = audit.body.changes.filter((row: any) => row.shiftId === shiftId).map((row: any) => row.operation);
  assert.ok(operations.includes("created"));
  assert.ok(operations.includes("updated"));
  assert.ok(operations.includes("reassigned"));
  assert.ok(audit.body.changes.every((row: any) => row.status === "approved"));

  const templateDate = addDays(todayArgentina(), 3);
  const templateMonth = templateDate.slice(0, 7);
  const templateName = `Empleado plantilla ${suffix}`;
  const templateEmployee = await request("/api/employees", {
    method: "POST",
    body: JSON.stringify({
      name: templateName,
      active: true,
      scheduleTemplate: {
        mode: "fixed",
        label: "Plantilla de prueba",
        rotation: "none",
        fixedShifts: [{ days: weekdaySpanish(templateDate), startTime: "15:10", endTime: "16:40" }],
        notes: "Prueba automatizada"
      }
    })
  });
  assert.equal(templateEmployee.response.status, 201);
  const scheduleFromTemplate = await request(`/api/schedule?month=${templateMonth}`);
  assert.ok(
    scheduleFromTemplate.body.shifts.some(
      (row: any) =>
        row.employeeId === templateEmployee.body.id && row.date === templateDate && row.startTime === "15:10" && row.endTime === "16:40"
    )
  );

  const changedTemplate = await request("/api/employees", {
    method: "POST",
    body: JSON.stringify({
      id: templateEmployee.body.id,
      name: templateName,
      active: true,
      scheduleTemplate: {
        mode: "fixed",
        label: "Plantilla actualizada",
        rotation: "none",
        fixedShifts: [{ days: weekdaySpanish(templateDate), startTime: "16:10", endTime: "17:40" }],
        notes: "Prueba automatizada"
      }
    })
  });
  assert.equal(changedTemplate.response.status, 200);
  const scheduleAfterTemplateChange = await request(`/api/schedule?month=${templateMonth}`);
  assert.equal(
    scheduleAfterTemplateChange.body.shifts.some(
      (row: any) => row.employeeId === templateEmployee.body.id && row.date === templateDate && row.startTime === "15:10"
    ),
    false
  );
  assert.ok(
    scheduleAfterTemplateChange.body.shifts.some(
      (row: any) => row.employeeId === templateEmployee.body.id && row.date === templateDate && row.startTime === "16:10"
    )
  );

  await close(server);
  server = await listen(app);
  baseUrl = serverUrl(server);
  const afterRestart = await request(`/api/schedule?month=${month}`);
  assert.equal(findShift(afterRestart.body, shiftId).employeeId, employeeB.body.id);
  assert.equal(afterRestart.body.businessHours.find((row: any) => row.date === date).openTime, "09:15");
  const restoredHours = await request(`/api/schedule/business-hours/${date}`, { method: "DELETE" });
  assert.equal(restoredHours.response.status, 200);
  const afterRestore = await request(`/api/schedule/business-hours?date=${date}`);
  assert.equal(afterRestore.body.isException, false);
  assert.equal(afterRestore.body.openTime, originalHours.body.openTime);

  const deleted = await request(`/api/schedule/shifts/${shiftId}`, { method: "DELETE" });
  assert.equal(deleted.response.status, 200);
  const deleteSecond = await request(`/api/schedule/shifts/${simultaneousOtherEmployee.body.id}`, { method: "DELETE" });
  assert.equal(deleteSecond.response.status, 200);

  const afterDelete = await request(`/api/schedule?month=${month}`);
  assert.equal(afterDelete.body.shifts.some((row: any) => row.id === shiftId), false);
  const auditAfterDelete = await request(`/api/schedule/changes?month=${month}`);
  assert.ok(auditAfterDelete.body.changes.some((row: any) => row.shiftId === shiftId && row.operation === "deleted"));

  const historical = previousMonthDate(todayArgentina());
  const historicalAttempt = await request("/api/schedule/shifts", {
    method: "POST",
    body: JSON.stringify(shiftPayload(employeeA.body.id, historical, "09:00", "10:00"))
  });
  assert.equal(historicalAttempt.response.status, 409);

  const historicalHours = await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date: historical, active: true, openTime: "09:15", closeTime: "13:45" })
  });
  assert.equal(historicalHours.response.status, 200);
  const historicalSchedule = await request(`/api/schedule?month=${historical.slice(0, 7)}`);
  const pastDay = historicalSchedule.body.businessHours.find((row: any) => row.date === historical);
  assert.equal(pastDay.openTime, "09:15");
  assert.equal(pastDay.closeTime, "13:45");
  assert.equal(pastDay.isException, true);
  assert.equal((await request(`/api/schedule/business-hours/${historical}`, { method: "DELETE" })).response.status, 200);
  assert.equal((await request(`/api/schedule/business-hours?date=${historical}`)).body.isException, false);

  const branch = await db.query<{ id: string }>(
    "select id from branches where organization_id = $1 and active = true order by created_at limit 1",
    [organization.rows[0].id]
  );
  assert.ok(branch.rows[0]?.id);
  const pastryId = randomUUID();
  const chipaId = randomUUID();
  for (const [id, name, cost] of [[pastryId, `Medialunas prueba ${suffix}`, 3200], [chipaId, `Chipa prueba ${suffix}`, null]] as const) {
    await db.query("insert into products (id, organization_id, canonical_name, cost) values ($1, $2, $3, $4)",
      [id, organization.rows[0].id, name, cost]);
  }
  for (const [productId, quantity, total] of [[pastryId, 274, 173500], [chipaId, 5140, 106912]] as const) {
    const documentId = randomUUID();
    await db.query(
      `insert into sales_documents (id, branch_id, document_type, sale_date, total, status, source)
       values ($1, $2, 'Factura', $3, $4, 'active', 'test')`,
      [documentId, branch.rows[0].id, date, total]
    );
    await db.query(
      `insert into sale_items (id, sales_document_id, original_name, normalized_product_id, quantity, line_total)
       values ($1, $2, $3, $4, $5, $6)`,
      [randomUUID(), documentId, productId, productId, quantity, total]
    );
  }
  const productPath = `/api/products/performance?from=${date}&to=${date}`;
  const beforeCosts = await request(productPath);
  assert.equal(beforeCosts.response.status, 200);
  const oldPastry = beforeCosts.body.products.find((row: any) => row.productId === pastryId);
  assert.equal(oldPastry.quantitySold, 274);
  assert.equal(oldPastry.unitCost, 3200);
  assert.equal(oldPastry.costUnit, null);
  assert.equal(oldPastry.estimatedCost, null);

  assert.equal((await request(`/api/products/${pastryId}/cost`, {
    method: "PATCH", body: JSON.stringify({ cost: 500, costBasis: "unit" })
  })).response.status, 200);
  assert.equal((await request(`/api/products/${chipaId}/cost`, {
    method: "PATCH", body: JSON.stringify({ cost: 10000, costBasis: "kg" })
  })).response.status, 200);
  const afterCosts = await request(productPath);
  assert.equal(afterCosts.response.status, 200);
  const pastry = afterCosts.body.products.find((row: any) => row.productId === pastryId);
  const chipa = afterCosts.body.products.find((row: any) => row.productId === chipaId);
  assert.equal(pastry.costUnit, "unit");
  assert.equal(pastry.estimatedCost, 137000);
  assert.equal(chipa.costUnit, "kg");
  assert.equal(chipa.quantitySold, 5.14);
  assert.equal(chipa.estimatedCost, 51400);

  const christmas = "2026-12-25";
  const christmasHours = await request(`/api/schedule/business-hours?date=${christmas}`);
  assert.equal(christmasHours.response.status, 200);
  assert.equal(christmasHours.body.closeTime, "19:30");
  assert.equal((await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date: christmas, active: true, openTime: "08:30", closeTime: "20:45" })
  })).response.status, 200);
  assert.equal((await request(`/api/schedule/business-hours?date=${christmas}`)).body.closeTime, "20:45");
  assert.equal((await request(`/api/schedule/business-hours/${christmas}`, { method: "DELETE" })).response.status, 200);

  const christmasEve = "2026-12-24";
  assert.equal((await request("/api/schedule/business-hours", {
    method: "PUT",
    body: JSON.stringify({ date: christmasEve, active: true, openTime: "08:00", closeTime: "14:00" })
  })).response.status, 200);
  const eveHours = await request(`/api/schedule/business-hours?date=${christmasEve}`);
  assert.equal(eveHours.body.openTime, "08:00");
  assert.equal(eveHours.body.closeTime, "14:00");
  assert.equal((await request(`/api/schedule/business-hours/${christmasEve}`, { method: "DELETE" })).response.status, 200);

  } finally {
    await close(server);
  }
});

function shiftPayload(employeeId: string, date: string, startTime: string, endTime: string) {
  return {
    employeeId,
    date,
    dateTo: null,
    startTime,
    endTime,
    breakMinutes: 0,
    isHoliday: false,
    isAbsence: false,
    notes: "Prueba automatizada"
  };
}

function findShift(schedule: Record<string, any>, id: string) {
  const shift = schedule.shifts.find((row: any) => row.id === id);
  assert.ok(shift, `No se encontro el turno ${id}`);
  return shift;
}

function todayArgentina() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function addDays(value: string, days: number) {
  const [year, month, day] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 1, day + days));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-${String(date.getUTCDate()).padStart(2, "0")}`;
}

function previousMonthDate(value: string) {
  const [year, month] = value.split("-").map(Number);
  const date = new Date(Date.UTC(year, month - 2, 15));
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, "0")}-15`;
}

function weekdayNumber(value: string) {
  const [year, month, day] = value.split("-").map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDay();
}

function weekdaySpanish(value: string) {
  return ["Domingos", "Lunes", "Martes", "Miercoles", "Jueves", "Viernes", "Sabados"][weekdayNumber(value)];
}

async function listen(app: { listen: (port: number, host: string, callback: () => void) => Server }) {
  return await new Promise<Server>((resolve) => {
    const server = app.listen(0, "127.0.0.1", () => resolve(server));
  });
}

function serverUrl(server: Server) {
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

async function close(server: Server) {
  await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
}
