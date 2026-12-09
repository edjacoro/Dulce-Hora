import assert from "node:assert/strict";
import test from "node:test";
import { parsePedidosYaCsv } from "../server/pedidosYaCsv.js";

const headers = [
  "Nro de pedido", "ID de tienda", "Nombre del local", "Estado del pedido", "Fecha del pedido",
  "Forma de pago", "Total parcial", "Ingreso estimado", "Monto en efectivo ya cobrado por el local",
  "Monto adeudado a PedidosYa", "Importe de pago", "Comisión", "Comisión por pago en línea", "Impuesto",
  "Descuento financiado por usted", "Total de costes de marketing"
];

function csv(rows: Record<string, string>[]) {
  return [headers.join(","), ...rows.map((row) => headers.map((header) => `"${row[header] ?? ""}"`).join(","))].join("\n");
}

const base = {
  "Nro de pedido": "1234567890",
  "ID de tienda": "123456",
  "Nombre del local": "Local prueba",
  "Estado del pedido": "Entregado",
  "Fecha del pedido": "2026-10-15 12:30",
  "Forma de pago": "Pago online",
  "Total parcial": "12.000,00",
  "Ingreso estimado": "7.268,97",
  "Monto en efectivo ya cobrado por el local": "0,00",
  "Monto adeudado a PedidosYa": "0,00",
  "Importe de pago": "7.268,97",
  "Comisión": "3.000,00",
  "Comisión por pago en línea": "200,00",
  "Impuesto": "500,00",
  "Descuento financiado por usted": "1.000,00",
  "Total de costes de marketing": "31,03"
};

test("lee importes monetarios y distingue cobro online y efectivo", () => {
  const result = parsePedidosYaCsv(csv([
    base,
    { ...base, "Nro de pedido": "1234567891", "Forma de pago": "Efectivo",
      "Monto en efectivo ya cobrado por el local": "17.450,00", "Monto adeudado a PedidosYa": "4.856,34",
      "Ingreso estimado": "12.593,66" }
  ]), "2026-10-01", "2026-10-31");
  assert.equal(result.orders.length, 2);
  assert.equal(result.orders[0].estimatedIncome, 7268.97);
  assert.equal(result.orders[0].commission, 3000);
  assert.equal(result.orders[1].paymentKind, "cash");
  assert.equal(result.orders[1].cashCollected - result.orders[1].amountOwed, result.orders[1].estimatedIncome);
});

test("excluye cancelados y entregados sin importes hasta la próxima descarga", () => {
  const result = parsePedidosYaCsv(csv([
    { ...base, "Estado del pedido": "Cancelado" },
    { ...base, "Nro de pedido": "1234567891", "Forma de pago": "", "Ingreso estimado": "0,00" }
  ]), "2026-10-01", "2026-10-31");
  assert.deepEqual(result.cancelledOrderIds, ["123456:1234567890"]);
  assert.equal(result.awaitingAmounts, 1);
  assert.equal(result.orders.length, 0);
});

test("rechaza duplicados, otras tiendas e intervalos demasiado amplios", () => {
  assert.throws(() => parsePedidosYaCsv(csv([base, base]), "2026-10-01", "2026-10-31"), /repetido/);
  assert.throws(() => parsePedidosYaCsv(csv([base, { ...base, "Nro de pedido": "1234567891", "ID de tienda": "654321" }]), "2026-10-01", "2026-10-31"), /mezcla tiendas/);
  assert.throws(() => parsePedidosYaCsv(csv([base]), "2026-10-01", "2026-11-01"), /31 dias/);
});
