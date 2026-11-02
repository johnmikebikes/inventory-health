import { test } from "node:test";
import assert from "node:assert/strict";
import { buildStyleRows, type StyleVariantMetric } from "./styles.ts";

const product = { id: "P1", title: "AF1 Low White", vendor: "NIKE", productType: "Footwear", status: "ACTIVE", preRelease: false };
const v = (o: Partial<StyleVariantMetric>): StyleVariantMetric => ({
  productId: "P1", locationId: "ALL", unitCostCents: 5000, priceCents: 11000, onHand: 0, available: 0, costCents: 0, retailCents: 0,
  sold28: 0, sold30: 0, sold90: 0, soldDeadWindow: 0, ageDays: null, oldestAgeDays: null, estimatedUnits: 0, bandUnits: {},
  isStockout: false, isLowStock: false, ...o,
});

test("rolls sizes up: weighted age, oldest age, and dollars by age band", () => {
  const [r] = buildStyleRows(
    [product],
    [
      v({ onHand: 3, available: 3, costCents: 15000, retailCents: 33000, sold28: 4, sold30: 4, sold90: 9, soldDeadWindow: 9, ageDays: 40, oldestAgeDays: 40, bandUnits: { "31-60": 3 } }),
      v({ onHand: 1, available: 1, costCents: 5000, retailCents: 11000, sold90: 1, soldDeadWindow: 1, ageDays: 200, oldestAgeDays: 200, estimatedUnits: 1, bandUnits: { "180+": 1 } }),
      v({ onHand: 0, available: 0, sold28: 3, sold30: 3, sold90: 5, soldDeadWindow: 5, isStockout: true }),
    ],
    [{ productId: "P1", locationId: "ALL", brokenRun: false, expectedSizes: 3, inStockSizes: 2 }],
    60,
  );
  assert.equal(r.onHand, 4);
  assert.equal(r.costCents, 20000);
  assert.equal(r.ageDays, 80); // (40*3 + 200*1) / 4
  assert.equal(r.oldestAgeDays, 200);
  assert.equal(r.newestAgeDays, 40);
  assert.equal(r.agedCostCents, 5000);
  assert.equal(r.bandCostCents["31-60"], 15000);
  assert.equal(r.bucket, "61-90");
  assert.equal(r.estimatedShare, 0.25);
  assert.equal(r.avgPriceCents, 11000);
  assert.equal(r.stockoutVariants, 1);
  assert.ok(Math.abs((r.sellThrough90 ?? 0) - 15 / 19) < 1e-9);
  assert.equal(r.isDead, false);
});

test("no sales in the window and old enough = dead stock", () => {
  const [r] = buildStyleRows([product], [v({ onHand: 2, available: 2, costCents: 10000, retailCents: 22000, ageDays: 200, oldestAgeDays: 200, bandUnits: { "180+": 2 } })], [], 60);
  assert.equal(r.isDead, true);
  assert.equal(r.weeksOfSupply, null);
});

test("pre-release never ages or counts as dead", () => {
  const [r] = buildStyleRows([{ ...product, status: "DRAFT", preRelease: true }], [v({ onHand: 5, available: 5, costCents: 25000, retailCents: 55000, ageDays: null, bandUnits: {} })], [], 60);
  assert.equal(r.bucket, "pre-release");
  assert.equal(r.isDead, false);
  assert.equal(r.agedCostCents, 0);
});
