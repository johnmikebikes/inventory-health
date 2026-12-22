/* eslint-env node, es2021 */
// Runs the real sync against a throwaway database and a pretend Shopify that misbehaves.
// Catches a removal rule that exists but isn't wired in. Never touches dev.sqlite or a real store.
//   npm run test:sync
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PrismaClient } from "@prisma/client";
import { createServer } from "vite";

const dir = mkdtempSync(join(tmpdir(), "ih-rehearsal-"));
const url = `file:${join(dir, "test.sqlite")}`;
const schema = join(dir, "schema.prisma");
writeFileSync(schema, readFileSync("prisma/schema.prisma", "utf8").replace("file:dev.sqlite", url));
execFileSync("node_modules/.bin/prisma", ["db", "push", "--skip-generate", "--schema", schema], { stdio: "pipe" });

const db = new PrismaClient({ datasourceUrl: url });
globalThis.prismaGlobal = db; // app/db.server.ts picks this up
delete process.env.SHOP_DOMAIN;
const vite = await createServer({ configFile: false, logLevel: "error", appType: "custom", server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } });
const { runFullSync } = await vite.ssrLoadModule("/app/lib/sync/run.server.ts");
const { movementWindow } = await vite.ssrLoadModule("/app/lib/sync/movements.server.ts");

// Skip the app's waiting (5 seconds per export check), so all scenarios finish in seconds.
const realTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...a) => realTimeout(fn, Math.min(ms ?? 0, 1), ...a);

const DAY = 86_400_000;
const today = new Date(new Date().toISOString().slice(0, 10) + "T00:00:00Z");
const daysAgo = (n) => new Date(today.getTime() - n * DAY);
const ymd = (d) => d.toISOString().slice(0, 10);
const COUNT = 100;
const all = Array.from({ length: COUNT }, (_, i) => i + 1);
const P = (i) => `gid://shopify/Product/${i}`;
const V = (i) => `gid://shopify/ProductVariant/${i}`;
const LOCS = ["Store", "Warehouse"];
const L = (name) => `gid://shopify/Location/${name}`;

/** Yesterday's database: every style has stock in both places, a 2-year-old receipt and a sale 3 days ago. */
async function reset() {
  for (const t of ["syncRun", "setting", "savedView", "dailySnapshot", "styleRow", "productMetric", "variantMetric", "inventoryMovementDaily", "inventoryLevel", "variant", "product", "location"]) await db[t].deleteMany();
  const old = daysAgo(1);
  await db.location.createMany({ data: LOCS.map((name) => ({ id: L(name), name, isActive: true, syncedAt: old })) });
  await db.product.createMany({ data: all.map((i) => ({ id: P(i), title: `Shoe ${i}`, handle: `s${i}`, vendor: "Brand", productType: "Shoes", status: "ACTIVE", tags: "[]", createdAt: daysAgo(700), publishedAt: daysAgo(700), updatedAt: old, syncedAt: old })) });
  await db.variant.createMany({ data: all.map((i) => ({ id: V(i), legacyId: String(i), productId: P(i), inventoryItemId: `I${i}`, title: "9", size: "9", priceCents: 10000, unitCostCents: 5000, tracked: true, createdAt: daysAgo(700), syncedAt: old })) });
  await db.inventoryLevel.createMany({ data: all.flatMap((i) => LOCS.map((name) => ({ variantId: V(i), locationId: L(name), available: 2, committed: 0, incoming: 0, onHand: 2, reserved: 0, damaged: 0, safetyStock: 0, qualityControl: 0, updatedAt: old, syncedAt: old }))) });
  await db.inventoryMovementDaily.createMany({ data: all.flatMap((i) => [
    { variantId: V(i), locationId: L("Store"), date: daysAgo(690), kind: "stock_in", qty: 5 },
    { variantId: V(i), locationId: L("Store"), date: daysAgo(3), kind: "sold", qty: 1 },
  ]) });
  await db.setting.create({ data: { key: "movements-backfill", value: JSON.stringify({ version: 2, through: ymd(daysAgo(1)) }) } });
}

/** A pretend Shopify. Defaults to a healthy night; each scenario breaks one thing. */
function shopify({ products = all, variants = products, alive = all, locs = LOCS, history = true, throttle = 0, lookupError = null, noFile = false } = {}) {
  const seen = { calls: 0, lookups: 0 };
  let exporting = "";
  const reply = (body) => new Response(JSON.stringify(body));
  const graphql = async (query, { variables = {} } = {}) => {
    seen.calls++;
    if (query.includes("RunningBulk")) return reply({ data: { bulkOperations: { nodes: [] } } });
    if (query.includes("RunBulk")) {
      exporting = variables.query.includes("productVariants") ? "variants" : "products";
      return reply({ data: { bulkOperationRunQuery: { bulkOperation: { id: "B", status: "CREATED" }, userErrors: [] } } });
    }
    if (query.includes("BulkStatus")) {
      const at = new Date().toISOString();
      const rows = exporting === "products"
        ? products.map((i) => ({ id: P(i), title: `Shoe ${i}`, handle: `s${i}`, vendor: "Brand", productType: "Shoes", status: "ACTIVE", tags: [], createdAt: daysAgo(700), publishedAt: daysAgo(700), updatedAt: at }))
        : variants.flatMap((i) => [
          { id: V(i), legacyResourceId: String(i), title: "9", price: "100.00", createdAt: daysAgo(700), selectedOptions: [{ name: "Size", value: "9" }], product: { id: P(i) }, inventoryItem: { id: `I${i}`, tracked: true, unitCost: { amount: "50.00" } } },
          ...locs.map((name) => ({ __parentId: V(i), updatedAt: at, location: { id: L(name) }, quantities: [{ name: "available", quantity: 3 }, { name: "on_hand", quantity: 3 }] })),
        ]);
      const file = rows.length && !noFile ? `data:application/jsonl;base64,${Buffer.from(rows.map((r) => JSON.stringify(r)).join("\n")).toString("base64")}` : null;
      return reply({ data: { node: { id: "B", status: "COMPLETED", errorCode: null, objectCount: String(rows.length), url: file } } });
    }
    if (query.includes("StillThere")) {
      seen.lookups++;
      if (lookupError) return reply({ errors: [{ message: lookupError }] });
      if (seen.lookups <= throttle) return reply({ errors: [{ message: "Throttled" }] });
      const live = new Set(alive.flatMap((i) => [P(i), V(i)]));
      return reply({ data: { nodes: variables.ids.map((id) => (live.has(id) ? { id } : null)) } });
    }
    if (query.includes("RunShopifyQL")) {
      const [, since, until] = variables.q.match(/SINCE (\S+) UNTIL (\S+)/);
      const day = ymd(daysAgo(3));
      const names = ["day", "product_variant_id", "inventory_location_name", "inventory_change_reason", "inventory_state", "inventory_adjustment_change"];
      const rows = history && since <= day && day <= until ? all.map((i) => [day, String(i), "Store", "order_fulfilled", "committed", -1]) : [];
      return reply({ data: { shopifyqlQuery: { parseErrors: [], tableData: { columns: names.map((name) => ({ name })), rows } } } });
    }
    if (query.includes("Locations")) return reply({ data: { locations: { nodes: LOCS.map((name) => ({ id: L(name), name, isActive: locs.includes(name) })) } } });
    throw new Error(`Unexpected request: ${query.slice(0, 80)}`);
  };
  return { admin: { graphql }, seen };
}

const counts = async () => ({ products: await db.product.count(), sizes: await db.variant.count(), levels: await db.inventoryLevel.count(), history: await db.inventoryMovementDaily.count() });
const FULL = { products: 100, sizes: 100, levels: 200, history: 200 };
const without = (n) => all.slice(n); // everything but the first n
const sync = async (night, shop = "test.myshopify.com") => {
  const s = shopify(night);
  let error = null, stats = null;
  try { ({ stats } = await runFullSync(s.admin, shop)); } catch (e) { error = e.message; }
  const run = await db.syncRun.findFirst({ orderBy: { startedAt: "desc" } });
  assert.equal(run.status, error ? "failed" : "succeeded", error);
  return { error, stats, ...s.seen };
};
const stops = (night, why, also) => async () => {
  await sync({}); // a good night first, so there are calculated numbers to keep
  const numbers = JSON.stringify(await db.styleRow.findMany({ orderBy: [{ productId: "asc" }, { locationId: "asc" }] }));
  assert.notEqual(numbers, "[]");
  const r = await sync(night);
  assert.match(r.error ?? "it passed", why);
  assert.deepEqual(await counts(), FULL);
  assert.equal(JSON.stringify(await db.styleRow.findMany({ orderBy: [{ productId: "asc" }, { locationId: "asc" }] })), numbers, "the calculated numbers changed");
  await also?.(r);
  assert.equal((await sync({})).error, null, "the next good night should pass");
  assert.deepEqual(await counts(), FULL);
};

const scenarios = {
  "a normal night passes and keeps history": async () => {
    const r = await sync({});
    assert.equal(r.error, null);
    assert.equal(r.lookups, 0);
    assert.deepEqual(await counts(), FULL);
  },
  "empty product export": stops({ products: [] }, /no products, but the app has 100/, (r) => assert.equal(r.lookups, 0)),
  "empty size export": stops({ products: all, variants: [] }, /no sizes, but the app has 100/),
  "40 products missing but still in Shopify": stops({ products: without(40), variants: all }, /incomplete.*at least 40/),
  "40 sizes missing but still in Shopify": stops({ products: all, variants: without(40) }, /incomplete.*at least 40/),
  "export has items but no file": stops({ noFile: true }, /gave no file/),
  "Shopify refuses to say what's deleted": stops({ products: without(3), lookupError: "ACCESS_DENIED" }, /ACCESS_DENIED/),
  "stock comes back empty": stops({ locs: [] }, /no stock levels/),
  "a week of history comes back empty": stops({ history: false }, /no inventory history/),
  "3 products missed by the export keep stock and history": async () => {
    const r = await sync({ products: without(3) });
    assert.equal(r.error, null);
    assert.deepEqual(await counts(), FULL);
    assert.deepEqual([r.stats.productsMissed, r.stats.productsRemoved, r.stats.variantsMissed, r.stats.variantsRemoved], [3, 0, 3, 0]);
  },
  "5 products really deleted: exactly those go": async () => {
    const r = await sync({ products: without(5), alive: without(5) });
    assert.equal(r.error, null);
    assert.deepEqual(await counts(), { products: 95, sizes: 95, levels: 190, history: 190 });
    assert.equal(await db.product.count({ where: { id: { in: all.slice(0, 5).map(P) } } }), 0);
    assert.equal(r.stats.productsRemoved, 5);
  },
  "4 sizes really deleted, their products stay": async () => {
    const r = await sync({ products: all, variants: without(4), alive: without(4) });
    assert.equal(r.error, null);
    assert.deepEqual(await counts(), { products: 100, sizes: 96, levels: 192, history: 192 });
    assert.equal(r.stats.variantsRemoved, 4);
  },
  "a real cleanup of 60 products passes": async () => {
    const r = await sync({ products: without(60), alive: without(60) });
    assert.equal(r.error, null);
    assert.equal((await counts()).products, 40);
  },
  "Shopify says slow down, then answers": async () => {
    const r = await sync({ products: without(5), alive: without(5), throttle: 3 });
    assert.equal(r.error, null);
    assert.equal((await counts()).products, 95);
  },
  "a location closes": async () => {
    const r = await sync({ locs: ["Store"] });
    assert.equal(r.error, null);
    assert.deepEqual(await counts(), { ...FULL, levels: 100 });
  },
  "a full history re-pull isn't blocked by empty weeks": async () => {
    await db.setting.update({ where: { key: "movements-backfill" }, data: { value: JSON.stringify({ version: 1, through: ymd(daysAgo(1)) }) } });
    const r = await sync({ history: false });
    assert.equal(r.error, null);
    assert.equal((await movementWindow()).backfill, false);
  },
  "first sync on an empty database": async () => {
    for (const t of ["product", "location", "setting"]) await db[t].deleteMany();
    const r = await sync({});
    assert.equal(r.error, null);
    assert.equal((await counts()).products, 100);
  },
  "another store is refused before anything is read": async () => {
    process.env.SHOP_DOMAIN = "test.myshopify.com";
    try {
      const r = await sync({ products: [500], alive: [] }, "other.myshopify.com");
      assert.match(r.error ?? "it passed", /won't sync other/);
      assert.equal(r.calls, 0);
      assert.deepEqual(await counts(), FULL);
      assert.equal((await sync({}, "test.myshopify.com")).error, null);
    } finally { delete process.env.SHOP_DOMAIN; }
  },
};

let failed = 0;
for (const [name, run] of Object.entries(scenarios)) {
  try {
    await reset();
    await run();
    console.log(`✔ ${name}`);
  } catch (e) {
    failed++;
    console.log(`not ok 1 - ${name}\n  ${String(e.message).split("\n").slice(0, 6).join("\n  ")}`);
  }
}
globalThis.setTimeout = realTimeout;
await db.$disconnect();
await vite.close();
rmSync(dir, { recursive: true, force: true });
console.log(`${Object.keys(scenarios).length - failed} of ${Object.keys(scenarios).length} passed`);
process.exit(failed ? 1 : 0);
