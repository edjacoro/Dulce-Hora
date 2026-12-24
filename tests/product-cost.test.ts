import assert from "node:assert/strict";
import test from "node:test";
import { productEstimatedCost, productQuantity } from "../server/productCost.ts";

test("costos por unidad usan piezas reales, no renglones de ticket", () => {
  assert.equal(productQuantity(274, "unit"), 274);
  assert.equal(productEstimatedCost(274, 500, "unit"), 137000);
});

test("costos por kilo convierten gramos y conservan decimales", () => {
  assert.equal(productQuantity(5140, "kg"), 5.14);
  assert.equal(productEstimatedCost(5140, 10000, "kg"), 51400);
  assert.equal(productQuantity(7900, "kg"), 7.9);
  assert.equal(productEstimatedCost(7900, 4000, "kg"), 31600);
});

test("un costo legado no se interpreta como costo por pieza", () => {
  assert.equal(productEstimatedCost(274, 3200, "legacy_line"), null);
  assert.equal(productEstimatedCost(274, null, "unit"), null);
});
