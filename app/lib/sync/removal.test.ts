import { test } from "node:test";
import assert from "node:assert/strict";

const { confirmGone, missedLimit, assertStockCameBack, assertMovementsCameBack, assertRightStore } = await import("./removal.ts");

const ids = (count: number) => Array.from({ length: count }, (_, i) => `P${i}`);
/** A pretend Shopify where only `alive` still exists. Records the size of each request. */
function shopify(alive: string[] = []) {
  const set = new Set(alive);
  const calls: number[] = [];
  const lookup = async (q: string[]) => { calls.push(q.length); return q.map((id) => (set.has(id) ? { id } : null)); };
  return { lookup, calls };
}
const waits: number[] = [];
const sleep = async (ms: number) => { waits.push(ms); };
const base = { label: "products", sleep };

test("nothing missing: no questions asked", async () => {
  const s = shopify();
  assert.deepEqual(await confirmGone({ ...base, missing: [], received: 0, total: 0, lookup: s.lookup }), { gone: [], missed: [] });
  assert.equal(s.calls.length, 0);
});

test("an empty export stops before asking Shopify", async () => {
  const s = shopify();
  await assert.rejects(confirmGone({ ...base, missing: ids(12962), received: 0, total: 12962, lookup: s.lookup }), /no products, but the app has 12,962\. No products were deleted/);
  assert.equal(s.calls.length, 0);
});

test("a partly empty export stops early, not after asking about everything", async () => {
  const s = shopify(ids(6000));
  await assert.rejects(confirmGone({ ...base, missing: ids(6000), received: 6962, total: 12962, lookup: s.lookup }), /incomplete/);
  assert.equal(s.calls.length, 1);
});

test("items still in Shopify are kept, gone items are listed exactly", async () => {
  const s = shopify(["P1", "P3"]);
  assert.deepEqual(await confirmGone({ ...base, missing: ids(5), received: 995, total: 1000, lookup: s.lookup }), { gone: ["P0", "P2", "P4"], missed: ["P1", "P3"] });
});

test("the limit is 1% or 25, whichever is more; at the limit passes, one over stops", async () => {
  assert.equal(missedLimit(100), 25);
  assert.equal(missedLimit(12962), 129);
  const at = shopify(ids(25));
  assert.equal((await confirmGone({ ...base, missing: ids(25), received: 75, total: 100, lookup: at.lookup })).missed.length, 25);
  const over = shopify(ids(26));
  await assert.rejects(confirmGone({ ...base, missing: ids(26), received: 74, total: 100, lookup: over.lookup }), /incomplete/);
});

test("a real cleanup of most of the catalog is allowed, 250 at a time, with pauses", async () => {
  const s = shopify();
  waits.length = 0;
  const r = await confirmGone({ ...base, missing: ids(601), received: 399, total: 1000, lookup: s.lookup });
  assert.equal(r.gone.length, 601);
  assert.deepEqual(s.calls, [250, 250, 101]);
  assert.deepEqual(waits, [250, 250]);
});

test("251 items: the one in the second request is matched to its own answer", async () => {
  const s = shopify(["P250"]);
  const r = await confirmGone({ ...base, missing: ids(251), received: 800, total: 1051, lookup: s.lookup });
  assert.deepEqual(r.missed, ["P250"]);
  assert.equal(r.gone.length, 250);
});

test("a short, empty or mismatched answer stops", async () => {
  const ask = (lookup: () => Promise<unknown>) => confirmGone({ ...base, missing: ids(3), received: 97, total: 100, lookup: lookup as never });
  await assert.rejects(ask(async () => [null, null]), /2 of 3/);
  await assert.rejects(ask(async () => undefined), /0 of 3/);
  await assert.rejects(ask(async () => [null, { id: "P2" }, null]), /didn't match/);
  await assert.rejects(ask(async () => [null, undefined, null]), /didn't match/);
});

test("waits and retries when Shopify says slow down, then finishes", async () => {
  let calls = 0;
  waits.length = 0;
  const lookup = async (q: string[]) => { if (++calls < 3) throw new Error('GraphQL error: [{"message":"Throttled"}]'); return q.map(() => null); };
  assert.equal((await confirmGone({ ...base, missing: ids(2), received: 98, total: 100, lookup })).gone.length, 2);
  assert.deepEqual(waits, [2000, 4000]);
});

test("gives up after repeated slow-downs, and at once on any other error", async () => {
  let calls = 0;
  const fail = (msg: string) => async () => { calls++; throw new Error(msg); };
  await assert.rejects(confirmGone({ ...base, missing: ids(2), received: 98, total: 100, lookup: fail("Throttled") }), /Throttled/);
  assert.equal(calls, 8);
  calls = 0;
  await assert.rejects(confirmGone({ ...base, missing: ids(2), received: 98, total: 100, lookup: fail("ACCESS_DENIED") }), /ACCESS_DENIED/);
  assert.equal(calls, 1);
});

test("stock: a total blank stops; a closed location or an empty store doesn't", () => {
  assert.throws(() => assertStockCameBack({ sizes: 10, levels: 0, existing: 40 }), /no stock levels/);
  assert.doesNotThrow(() => assertStockCameBack({ sizes: 10, levels: 5, existing: 40 }));
  assert.doesNotThrow(() => assertStockCameBack({ sizes: 10, levels: 0, existing: 0 }));
  assert.doesNotThrow(() => assertStockCameBack({ sizes: 0, levels: 0, existing: 0 }));
});

test("history: a blank week stops on a normal night, not during a re-pull or on a quiet day", () => {
  const w = { since: "2026-12-14", until: "2026-12-20" };
  assert.throws(() => assertMovementsCameBack({ ...w, rows: 0, existing: 300, backfill: false }), /300 entries/);
  assert.doesNotThrow(() => assertMovementsCameBack({ ...w, rows: 0, existing: 300, backfill: true }));
  assert.doesNotThrow(() => assertMovementsCameBack({ ...w, rows: 0, existing: 0, backfill: false }));
  assert.doesNotThrow(() => assertMovementsCameBack({ ...w, rows: 1, existing: 300, backfill: false }));
});

test("store: another store is refused; no setting means no check", () => {
  assert.throws(() => assertRightStore("other.myshopify.com", "corporategotem.myshopify.com"), /won't sync other/);
  assert.doesNotThrow(() => assertRightStore("CorporateGotEm.myshopify.com", "corporategotem.myshopify.com"));
  assert.doesNotThrow(() => assertRightStore("dev.myshopify.com", undefined));
});
