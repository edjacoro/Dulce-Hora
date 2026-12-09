import assert from "node:assert/strict";
import test from "node:test";
import { parsePedidosYaSettlements } from "../server/pedidosYaSettlement.js";

const header = "from;to;sales;services;operations;advertising;refunds;adjustments;taxes;cash_collected;net_settlement";
const week = "2026-10-05;2026-10-11;2557002;-632447.5;-207845.85;-203401.43;40736.25;0;-212688.47;-292804;1048551";

test("valida el neto semanal con todos los descuentos y el efectivo cobrado", () => {
  const result = parsePedidosYaSettlements(`${header}\n${week}`);
  assert.equal(result.length, 1);
  assert.equal(result[0].netSettlement, 1048551);
  assert.equal(result[0].advertising, -203401.43);
  assert.equal(result[0].cashCollected, -292804);
});

test("rechaza una liquidación cuyo neto no cierra", () => {
  assert.throws(() => parsePedidosYaSettlements(`${header}\n${week.replace(";1048551", ";1048552")}`), /no coincide/);
});

test("rechaza semanas duplicadas o con días faltantes", () => {
  assert.throws(() => parsePedidosYaSettlements(`${header}\n${week}\n${week}`), /duplicada/);
  assert.throws(() => parsePedidosYaSettlements(`${header}\n${week.replace("2026-10-11", "2026-10-10")}`), /Semana invalida/);
});
