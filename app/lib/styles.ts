// Builds one row per style (product) per location from variant metrics.
// Pure (no database) so the nightly calculation and tests share it.
import { AGE_BANDS, band } from "./aging.ts";
import type { ProductRow } from "./types";

export type StyleProduct = {
  id: string; title: string; vendor: string; productType: string; status: string; preRelease: boolean;
};
export type StyleVariantMetric = {
  productId: string; locationId: string; unitCostCents: number | null; priceCents: number;
  onHand: number; available: number; costCents: number; retailCents: number;
  sold28: number; sold30: number; sold90: number; soldDeadWindow: number;
  ageDays: number | null; oldestAgeDays: number | null; estimatedUnits: number;
  bandUnits: Record<string, number>;
  isStockout: boolean; isLowStock: boolean;
};
export type StyleSizes = { productId: string; locationId: string; brokenRun: boolean; expectedSizes: number; inStockSizes: number };

export type StyleRow = ProductRow & { locationId: string };

const AGED_BANDS = new Set(["91-180", "180+"]);

export function buildStyleRows(
  products: StyleProduct[],
  metrics: StyleVariantMetric[],
  sizes: StyleSizes[],
  deadStockMinAgeDays: number,
): StyleRow[] {
  const byId = new Map(products.map((p) => [p.id, p]));
  const sizeBy = new Map(sizes.map((s) => [`${s.productId}|${s.locationId}`, s]));
  type Acc = StyleRow & { soldDead: number; sold28: number; ageWeight: number; ageUnits: number; estUnits: number };
  const rows = new Map<string, Acc>();

  for (const m of metrics) {
    const p = byId.get(m.productId);
    if (!p) continue;
    const key = `${p.id}|${m.locationId}`;
    let r = rows.get(key);
    if (!r) {
      const s = sizeBy.get(key);
      r = {
        id: p.id, locationId: m.locationId, title: p.title, vendor: p.vendor, productType: p.productType, status: p.status,
        onHand: 0, available: 0, costCents: 0, retailCents: 0, sold28: 0, sold30: 0, sold90: 0, soldDead: 0,
        sellThrough30: null, sellThrough90: null, weeksOfSupply: null,
        ageDays: null, ageEstimated: false, oldestAgeDays: null, newestAgeDays: null,
        agedCostCents: 0, bandCostCents: Object.fromEntries(AGE_BANDS.map((b) => [b, 0])), estimatedShare: 0,
        preRelease: p.preRelease, avgPriceCents: 0,
        bucket: "no-stock", isDead: false,
        stockoutVariants: 0, lowStockVariants: 0,
        brokenRun: s?.brokenRun ?? false, expectedSizes: s?.expectedSizes ?? 0, inStockSizes: s?.inStockSizes ?? 0,
        missingCost: false,
        ageWeight: 0, ageUnits: 0, estUnits: 0,
      };
      rows.set(key, r);
    }
    const units = Math.max(m.onHand, 0);
    r.onHand += units;
    r.available += Math.max(m.available, 0);
    r.costCents += m.costCents;
    r.retailCents += m.retailCents;
    r.sold28 += m.sold28;
    r.sold30 += m.sold30;
    r.sold90 += m.sold90;
    r.soldDead += m.soldDeadWindow;
    if (m.isStockout) r.stockoutVariants++;
    if (m.isLowStock) r.lowStockVariants++;
    if (units > 0 && m.unitCostCents === null) r.missingCost = true;
    if (units > 0 && m.ageDays !== null) {
      r.ageWeight += m.ageDays * units;
      r.ageUnits += units;
      r.estUnits += Math.min(units, m.estimatedUnits);
      if (m.oldestAgeDays !== null) r.oldestAgeDays = Math.max(r.oldestAgeDays ?? 0, m.oldestAgeDays);
      r.newestAgeDays = r.newestAgeDays === null ? m.ageDays : Math.min(r.newestAgeDays, m.ageDays);
    }
    const cost = m.unitCostCents ?? 0;
    for (const [b, u] of Object.entries(m.bandUnits)) {
      const c = Math.round(u * cost);
      r.bandCostCents[b] = (r.bandCostCents[b] ?? 0) + c;
      if (AGED_BANDS.has(b)) r.agedCostCents += c;
    }
  }

  const out: StyleRow[] = [];
  for (const r of rows.values()) {
    const st = (sold: number) => (sold + r.onHand > 0 ? sold / (sold + r.onHand) : null);
    r.sellThrough30 = st(r.sold30);
    r.sellThrough90 = st(r.sold90);
    r.weeksOfSupply = r.sold28 > 0 ? r.available / (r.sold28 / 4) : null;
    r.ageDays = r.preRelease || !r.ageUnits ? null : Math.round(r.ageWeight / r.ageUnits);
    r.estimatedShare = r.ageUnits ? r.estUnits / r.ageUnits : 0;
    r.ageEstimated = r.estimatedShare >= 0.5;
    r.avgPriceCents = r.onHand ? Math.round(r.retailCents / r.onHand) : 0;
    r.bucket = r.onHand <= 0 ? "no-stock" : r.preRelease ? "pre-release" : r.ageDays === null ? "no-stock" : band(r.ageDays);
    r.isDead = !r.preRelease && r.onHand > 0 && r.soldDead === 0 && r.ageDays !== null && r.ageDays > deadStockMinAgeDays;
    if (r.preRelease) {
      r.agedCostCents = 0;
      r.bandCostCents = Object.fromEntries(AGE_BANDS.map((b) => [b, 0]));
    }
    const { soldDead: _sd, sold28: _s28, ageWeight: _w, ageUnits: _u, estUnits: _e, ...row } = r;
    out.push(row);
  }
  return out;
}
