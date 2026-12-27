import assert from "node:assert/strict";
import test from "node:test";
import type { ProductPerformance } from "../src/app/api.ts";
import { answerProductQuestion, monthRangeFromQuestion } from "../src/app/aiProductAnswers.ts";

function performance(
  rows: Array<{ label: string; quantity: number; revenue: number; unit: "unit" | "kg" | null }>
): ProductPerformance {
  return {
    range: { from: "2026-12-01", to: "2026-12-31" },
    summary: { soldProducts: rows.length },
    products: rows.map((row) => ({
      label: row.label,
      quantitySold: row.quantity,
      revenue: row.revenue,
      costUnit: row.unit
    }))
  } as ProductPerformance;
}

test("interpreta un mes escrito en la pregunta", () => {
  assert.deepEqual(
    monthRangeFromQuestion("¿Cuántos pan dulces se vendieron en diciembre de 2026?", "2025-07-12"),
    {
      from: "2026-12-01",
      to: "2026-12-31"
    }
  );
  assert.deepEqual(monthRangeFromQuestion("Medialunas en febrero", "2028-07-12"), {
    from: "2028-02-01",
    to: "2028-02-29"
  });
  assert.deepEqual(monthRangeFromQuestion("Pan dulces en diciembre", "2026-07-12"), {
    from: "2025-12-01",
    to: "2025-12-31"
  });
  assert.equal(monthRangeFromQuestion("Medialunas del rango", "2026-07-12"), null);
});

test("agrupa todas las variedades de pan dulce y suma cantidad y venta", () => {
  const data = performance([
    { label: "PAN DULCE CON FRUTAS", quantity: 12, revenue: 120000, unit: "unit" },
    { label: "Pan Dulce Chocolate", quantity: 8, revenue: 96000, unit: "unit" },
    { label: "Pan francés", quantity: 100, revenue: 10000, unit: "kg" }
  ]);
  const answer = answerProductQuestion(
    "¿Cuántos pan dulces de todas las variedades se vendieron en diciembre y cuál fue su valor?",
    data,
    1
  );
  assert.ok(answer);
  assert.match(answer.title, /pan dulce: 2 variedades/);
  assert.match(answer.text, /20 unidades/);
  assert.match(answer.text, /216\.000/);
  assert.equal(answer.bars.length, 2);
  assert.equal(
    answer.bars.reduce((sum, bar) => sum + bar.value, 0),
    216000
  );
  assert.equal(answerProductQuestion("Pan dulces", data)?.bars.length, 2);
});

test("responde por medialunas con unidades y valor, aunque haya otras facturas", () => {
  const data = performance([
    { label: "Medialunas", quantity: 274, revenue: 173500, unit: "unit" },
    { label: "Surtidas", quantity: 54, revenue: 38500, unit: "unit" }
  ]);
  const answer = answerProductQuestion(
    "¿Cuántas medialunas se vendieron y cuál fue el valor total?",
    data,
    0.82
  );
  assert.ok(answer);
  assert.match(answer.text, /274 unidades/);
  assert.match(answer.text, /173\.500/);
  assert.match(answer.text, /82%/);
  assert.equal(answer.bars.length, 1);
});

test("no mezcla kilos y piezas ni presenta unidades no configuradas como verificadas", () => {
  const mixed = performance([
    { label: "PAN DULCE FAMILIAR", quantity: 3, revenue: 30000, unit: "unit" },
    { label: "PAN DULCE A GRANEL", quantity: 1.5, revenue: 15000, unit: "kg" }
  ]);
  assert.match(
    answerProductQuestion("Cuantos pan dulces vendieron", mixed)?.text ?? "",
    /no se suman entre sí/
  );
  const legacy = performance([{ label: "Medialunas", quantity: 274, revenue: 173500, unit: null }]);
  assert.match(
    answerProductQuestion("Cuantas medialunas se vendieron", legacy)?.text ?? "",
    /cantidad registrada es 274; la unidad de medida aún no está configurada/
  );
});

test("mantiene las consultas generales y no inventa productos ausentes", () => {
  const data = performance([]);
  assert.equal(answerProductQuestion("Top 10 productos del mes", data), null);
  assert.equal(answerProductQuestion("Como fue el ticket promedio y los articulos por ticket", data), null);
  assert.equal(answerProductQuestion("Que productos no se vendieron", data), null);
  assert.equal(answerProductQuestion("Que productos tienen mas merma", data), null);
  assert.match(
    answerProductQuestion("Cuantos pan dulces vendieron", data)?.text ?? "",
    /No encontré productos/
  );
});
