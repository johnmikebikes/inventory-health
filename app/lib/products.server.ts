import prisma from "../db.server";
import { cached } from "./cache.server";
import { nameKey } from "./names";
import { statusesFor, type Filters } from "./filters.server";

/**
 * One row per product (style) for the chosen location. Every screen and every
 * drill-down reads from this, so a number on the Overview always matches the
 * list behind it.
 *
 * A style's age = the age of its oldest stock still on hand.
 */
export type { ProductRow, Flag } from "./types";
import type { ProductRow, Flag } from "./types";


/** All style rows for a location, cached in memory until the next recalculation. */
async function styleRowsFor(locationId: string): Promise<ProductRow[]> {
  return cached(`styles:${locationId}`, async () => {
    const rows = await prisma.styleRow.findMany({ where: { locationId } });
    return rows.map(({ productId, locationId: _l, computedAt: _c, bandCostCents, ...r }) => ({
      id: productId,
      ...r,
      bandCostCents: JSON.parse(bandCostCents || "{}") as Record<string, number>,
    }));
  });
}

export async function getProductRows(filters: Filters): Promise<ProductRow[]> {
  const statuses = new Set(statusesFor(filters));
  const rows = await styleRowsFor(filters.locationId);
  // Compare by grouped name so older saved views ("NIKE") still match "Nike".
  const vendorKey = filters.vendor ? nameKey(filters.vendor) : null;
  const typeKey = filters.productType ? nameKey(filters.productType) : null;
  return rows.filter(
    (r) =>
      statuses.has(r.status) &&
      (!vendorKey || nameKey(r.vendor) === vendorKey) &&
      (!typeKey || nameKey(r.productType) === typeKey),
  );
}

/** Rows behind a drill-down. With ?bucket=, each row carries the cost it has in that age band. */
export function applyDrilldown(rows: ProductRow[], q: URLSearchParams): (ProductRow & { bandCents?: number })[] {
  const flag = q.get("flag") as Flag | null;
  const bucket = q.get("bucket");
  const out: (ProductRow & { bandCents?: number })[] = [];
  for (const r of rows) {
    if (bucket === "pre-release" && !(r.preRelease && r.onHand > 0)) continue;
    if (bucket && bucket !== "pre-release" && !((r.bandCostCents[bucket] ?? 0) > 0)) continue;
    let keep: boolean;
    switch (flag) {
      case "dead": keep = r.isDead; break;
      case "aged": keep = r.agedCostCents > 0; break;
      case "stockout": keep = r.stockoutVariants > 0; break;
      case "low": keep = r.lowStockVariants > 0; break;
      case "broken": keep = r.brokenRun; break;
      case "missingcost": keep = r.missingCost; break;
      default: keep = flag ? true : r.onHand > 0 || r.stockoutVariants > 0;
    }
    if (!keep) continue;
    out.push(bucket ? { ...r, bandCents: bucket === "pre-release" ? r.costCents : r.bandCostCents[bucket] ?? 0 } : r);
  }
  return out;
}

export function summarize(rows: ProductRow[]) {
  let cost = 0, retail = 0, units = 0, sold90 = 0, aged = 0, dead = 0, stockouts = 0, low = 0, broken = 0;
  const byBucket: Record<string, number> = {};
  const byVendor = new Map<string, { cost: number; units: number; sold90: number; styles: number }>();
  for (const r of rows) {
    cost += r.costCents; retail += r.retailCents; units += r.onHand; sold90 += r.sold90;
    aged += r.agedCostCents;
    if (r.isDead) dead += r.costCents;
    stockouts += r.stockoutVariants;
    low += r.lowStockVariants;
    if (r.brokenRun) broken++;
    // Value by age comes from the receipt layers, so one style can sit in several bands.
    if (r.preRelease) byBucket["pre-release"] = (byBucket["pre-release"] ?? 0) + r.costCents;
    else for (const [b, c] of Object.entries(r.bandCostCents)) byBucket[b] = (byBucket[b] ?? 0) + c;
    if (r.onHand > 0) {
      const v = byVendor.get(r.vendor) ?? { cost: 0, units: 0, sold90: 0, styles: 0 };
      v.cost += r.costCents; v.units += r.onHand; v.sold90 += r.sold90; v.styles++;
      byVendor.set(r.vendor, v);
    }
  }
  const topVendors = [...byVendor.entries()]
    .sort((a, b) => b[1].cost - a[1].cost)
    .slice(0, 10)
    .map(([vendor, v]) => ({ vendor, ...v, sellThrough90: v.sold90 + v.units > 0 ? v.sold90 / (v.sold90 + v.units) : null }));
  return {
    kpis: {
      costCents: cost, retailCents: retail, units,
      sellThrough90: sold90 + units > 0 ? sold90 / (sold90 + units) : null,
      agedShare: cost > 0 ? aged / cost : null,
      agedCostCents: aged, deadCostCents: dead, stockouts, lowStock: low, brokenRuns: broken,
    },
    byBucket,
    topVendors,
  };
}
