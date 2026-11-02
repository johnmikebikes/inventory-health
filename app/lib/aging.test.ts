import { test } from "node:test";
import assert from "node:assert/strict";
import { agingBucket, clockStartFor, isPreRelease, receiptLayers, summarizeLayers, type Movement } from "./aging.ts";

const d = (s: string) => new Date(`${s}T00:00:00.000Z`);
const m = (date: string, kind: string, qty: number, locationId = "L1"): Movement => ({ locationId, date: d(date), kind, qty });
const today = d("2026-11-01");
const ages = (ls: ReturnType<typeof receiptLayers>) => ls.map((l) => [l.date.toISOString().slice(0, 10), l.qty, l.confidence]);

test("restocked core style is young: sales use up the oldest pairs first", () => {
  // AF1: 10 in Jan, sold 8, restocked 10 in Sep, sold 3 -> 9 left, all from September
  const ls = receiptLayers(
    [m("2026-01-05", "stock_in", 10), m("2026-03-01", "sold", 8), m("2026-09-01", "stock_in", 10), m("2026-09-20", "sold", 3)],
    9, d("2025-12-01"));
  assert.deepEqual(ages(ls), [["2026-09-01", 9, "inferred"]]);
  assert.equal(summarizeLayers(ls, today, null).weightedAgeDays, 61);
});

test("mixed-age style shows its age spread, not just the oldest pair", () => {
  // 1 pair from Jan + 30 from October
  const ls = receiptLayers([m("2026-01-10", "stock_in", 5), m("2026-02-01", "sold", 4), m("2026-10-01", "stock_in", 30)], 31, d("2026-01-01"));
  const s = summarizeLayers(ls, today, null);
  assert.equal(s.oldestAgeDays, 295);
  assert.equal(s.bandUnits["180+"], 1);
  assert.equal(s.bandUnits["31-60"], 30);
  assert.ok((s.weightedAgeDays ?? 0) < 60);
});

test("stock from before history (2020) is estimated", () => {
  const ls = receiptLayers([], 3, d("2020-01-04"));
  assert.deepEqual(ages(ls), [["2020-01-04", 3, "estimated"]]);
});

test("manual adjustments count as receipts; shrink removes the oldest", () => {
  const ls = receiptLayers([m("2026-05-01", "stock_in", 6), m("2026-06-01", "stock_in", 4), m("2026-07-01", "adjust_out", 6)], 4, d("2026-05-01"));
  assert.deepEqual(ages(ls), [["2026-06-01", 4, "inferred"]]);
});

test("Received reason = exact", () => {
  const ls = receiptLayers([m("2026-10-01", "received", 12)], 12, d("2026-09-01"));
  assert.equal(ls[0].confidence, "exact");
});

test("stock on hand before the first recorded move gets the created date; sales use it first", () => {
  const ls = receiptLayers([m("2026-10-01", "stock_in", 2), m("2026-10-02", "sold", 2)], 3, d("2025-02-01"));
  assert.deepEqual(ages(ls), [["2025-02-01", 1, "inferred"], ["2026-10-01", 2, "inferred"]]);
});

test("oversold then received: the receipt pays off the debt first", () => {
  const ls = receiptLayers([m("2026-08-01", "sold", 2), m("2026-08-05", "stock_in", 5)], 3, d("2026-08-01"));
  assert.deepEqual(ages(ls), [["2026-08-05", 3, "inferred"]]);
});

test("pre-release: clock starts at first sale or publish, whichever is first", () => {
  assert.equal(clockStartFor(d("2026-09-10"), d("2026-10-01"))?.toISOString().slice(0, 10), "2026-09-10"); // sold in POS before launch
  const ls = receiptLayers([m("2026-06-01", "stock_in", 10)], 10, d("2026-06-01"));
  // received in June, sat until a POS sale in Sept -> aged from Sept
  assert.equal(summarizeLayers(ls, today, d("2026-09-10")).weightedAgeDays, 52);
});

test("pre-release rules", () => {
  const base = { publishedAt: null, createdAt: d("2026-08-01"), hasAnySale: false, today, maxDays: 180 };
  assert.equal(isPreRelease({ ...base, status: "DRAFT" }), true);
  assert.equal(isPreRelease({ ...base, status: "ACTIVE" }), true); // unpublished, recent, never sold
  assert.equal(isPreRelease({ ...base, status: "ACTIVE", hasAnySale: true }), false); // turned on in POS and sold
  assert.equal(isPreRelease({ ...base, status: "ACTIVE", createdAt: d("2024-01-01") }), false); // old and stuck
  assert.equal(isPreRelease({ ...base, status: "ARCHIVED" }), false);
});

test("aging buckets", () => {
  assert.equal(agingBucket(30, true, false), "0-30");
  assert.equal(agingBucket(91, true, false), "91-180");
  assert.equal(agingBucket(400, true, false), "180+");
  assert.equal(agingBucket(null, true, true), "pre-release");
  assert.equal(agingBucket(null, false, false), "no-stock");
});
