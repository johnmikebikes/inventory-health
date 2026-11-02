import { test } from "node:test";
import assert from "node:assert/strict";

const rules = await import("./classify-rules.ts");

test("receipts, sales, returns and shrink map to the right kinds", () => {
  const c = rules.classify;
  assert.deepEqual(c("manual_adjustment", "available", 6), { kind: "stock_in", qty: 6 });
  assert.deepEqual(c("correction", "available", -2), { kind: "adjust_out", qty: 2 });
  assert.deepEqual(c("received", "available", 12), { kind: "received", qty: 12 });
  assert.deepEqual(c("order_fulfilled", "committed", -1), { kind: "sold", qty: 1 });
  assert.deepEqual(c("restock", "available", 1), { kind: "returned", qty: 1 });
  assert.deepEqual(c("damaged", "available", -1), { kind: "adjust_out", qty: 1 });
  assert.equal(c("shipment_received", "available", 5), null); // transfer between our own locations
  assert.equal(c("order_fulfilled", "available", -1), null);
});
