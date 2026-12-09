import assert from "node:assert/strict";
import test from "node:test";
import { hasParseableDetail } from "../server/dulceHoraClient.js";
import { listingTypeFromDetail } from "../server/dulceHoraSync.js";

test("se aceptan detalles agrupados con formato de arreglo", () => {
  assert.equal(hasParseableDetail([["producto", 100]]), true);
  assert.equal(hasParseableDetail('[["producto",100]]'), true);
  assert.equal(hasParseableDetail("[]"), true);
});

test("no se marcan como completos los detalles ausentes o malformados", () => {
  assert.equal(hasParseableDetail(null), false);
  assert.equal(hasParseableDetail(""), false);
  assert.equal(hasParseableDetail("no es JSON"), false);
  assert.equal(hasParseableDetail('{"producto":1}'), false);
});

test("las facturas B del informe agrupado coinciden con el registro diario", () => {
  assert.equal(listingTypeFromDetail(6), "B");
  assert.equal(listingTypeFromDetail(8), "B");
  assert.equal(listingTypeFromDetail(11), "C");
  assert.equal(listingTypeFromDetail("X"), "X");
});
