import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MARKDOWN as S, priceChange, roundPrice, suggest } from "./markdown.ts";
import type { ProductRow } from "./types";

const today = new Date("2026-11-01T00:00:00Z");
const row = (o: Partial<ProductRow>): ProductRow => ({
  id: "P1", title: "Dunk Low", vendor: "Nike", productType: "Footwear", status: "ACTIVE",
  onHand: 12, available: 12, costCents: 72000, retailCents: 132000, sold30: 1, sold90: 2,
  sellThrough30: 0.08, sellThrough90: 0.14, weeksOfSupply: 48, ageDays: 130, ageEstimated: false,
  oldestAgeDays: 200, newestAgeDays: 90, agedCostCents: 60000, bandCostCents: {}, estimatedShare: 0, preRelease: false,
  avgPriceCents: 11000, bucket: "91-180", isDead: false, stockoutVariants: 0, lowStockVariants: 0, brokenRun: false,
  expectedSizes: 10, inStockSizes: 8, missingCost: false, ...o,
});
const ctx = { tags: [], watchlisted: false, last: null };

test("aged, slow style gets step 2 at 30%", () => {
  const s = suggest(row({}), ctx, S, today);
  assert.equal(s.tier, 2);
  assert.equal(s.percent, 30);
  assert.equal(s.status, "suggest");
});

test("dead and old goes to step 3", () => {
  const s = suggest(row({ isDead: true, ageDays: 200, sold90: 0, weeksOfSupply: null }), ctx, S, today);
  assert.equal(s.tier, 3);
  assert.ok(s.reasons.includes("No sales in 90 days"));
});

test("young but slow gets step 1; selling fine is held", () => {
  assert.equal(suggest(row({ ageDays: 70 }), ctx, S, today).tier, 1);
  const held = suggest(row({ ageDays: 70, weeksOfSupply: 4, sellThrough90: 0.6 }), ctx, S, today);
  assert.equal(held.status, "hold");
});

test("forever styles, pre-release, limited tag and cooldown are held with a reason", () => {
  assert.ok(suggest(row({}), { ...ctx, watchlisted: true }, S, today).blockers.includes("Always-in-stock style"));
  assert.ok(suggest(row({ preRelease: true }), ctx, S, today).blockers.includes("Pre-release"));
  assert.ok(suggest(row({}), { ...ctx, tags: ["Limited"] }, S, today).blockers.some((b) => b.includes("limited")));
  const recent = { tier: 1, appliedAt: new Date("2026-10-25T00:00:00Z") };
  assert.equal(suggest(row({}), { ...ctx, last: recent }, S, today).status, "hold");
});

test("ladder: after the cooldown it takes the next step", () => {
  const last = { tier: 2, appliedAt: new Date("2026-09-15T00:00:00Z") };
  const s = suggest(row({}), { ...ctx, last }, S, today);
  assert.equal(s.tier, 3);
  assert.equal(s.percent, 40);
});

test("rounding never goes above the raw price", () => {
  assert.equal(roundPrice(8800, "99"), 8799);
  assert.equal(roundPrice(8850, "99"), 8799);
  assert.equal(roundPrice(8899, "99"), 8899);
  assert.equal(roundPrice(8850, "00"), 8800);
});

test("price change keeps compare-at as a price we charged and respects the margin floor", () => {
  const a = priceChange(11000, null, 6000, 30, "99", 15);
  assert.deepEqual(a.ok && [a.newPriceCents, a.newCompareCents, a.flooredAtMargin], [7699, 11000, false]);
  const b = priceChange(8000, 11000, 6000, 30, "99", 15); // already on sale (manual %): keep the original compare-at
  assert.ok(b.ok && b.newCompareCents === 11000);
  assert.ok(b.ok && b.flooredAtMargin && b.newPriceCents === 7099); // 6000 / 0.85 = 70.59 -> 70.99
  const c = priceChange(7000, null, 6000, 30, "99", 15);
  assert.equal(c.ok, false);
});

test("ladder steps are % off the original price, not the sale price", () => {
  // Step 1 took $110 -> $87.99 (compare-at $110). Step 2 at 30% = 30% off $110 = $76.99.
  const r = priceChange(8799, 11000, 4000, 30, "99", 15, { offOriginal: true });
  assert.ok(r.ok && r.newPriceCents === 7699 && r.newCompareCents === 11000);
  // A manual 20% batch on the same sale item takes 20% off the current $87.99.
  const m = priceChange(8799, 11000, 4000, 20, "99", 15);
  assert.ok(m.ok && m.newPriceCents === 6999); // 70.39 rounds down to 69.99
});

test("no cost or a tiny price is skipped, never guessed", () => {
  assert.equal(priceChange(11000, null, null, 20, "99", 15).ok, false);
  assert.equal(priceChange(60, null, 1, 50, "99", -50).ok, false);
});
