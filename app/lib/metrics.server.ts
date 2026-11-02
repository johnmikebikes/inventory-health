import prisma from "../db.server";
import type { Prisma } from "@prisma/client";
import { getSettings, type HealthSettings } from "./settings.server";
import { agingBucket, AGE_BANDS, clockStartFor, isPreRelease, receiptLayers, summarizeLayers, type Movement } from "./aging";
import { buildStyleRows } from "./styles";
import { canonicalLabels, labelFor } from "./names";
import { bumpCacheVersion } from "./cache.server";
import { withRecomputeLock } from "./lock.server";

const DAY = 86_400_000;
const ALL = "ALL";
const PAGE = 250;

const sumSold = (ms: Movement[], since: number) =>
  Math.max(
    0,
    ms.reduce((acc, m) => {
      if (m.date.getTime() < since) return acc;
      if (m.kind === "sold") return acc + m.qty;
      if (m.kind === "returned") return acc - m.qty;
      return acc;
    }, 0),
  );

const sellThrough = (sold: number, onHand: number) => {
  const denom = sold + Math.max(onHand, 0);
  return denom > 0 ? sold / denom : null;
};

const chunks = <T,>(xs: T[], n = 1000) => Array.from({ length: Math.ceil(xs.length / n) }, (_, i) => xs.slice(i * n, i * n + n));

/** Recalculates every metric. Only one runs at a time; extra calls queue one rerun. */
export function computeMetrics(now = new Date(), settingsIn?: HealthSettings) {
  return withRecomputeLock(() => compute(now, settingsIn));
}

async function compute(now: Date, settingsIn?: HealthSettings) {
  const settings = settingsIn ?? (await getSettings());
  const today = new Date(Math.floor(now.getTime() / DAY) * DAY);
  const since = (days: number) => today.getTime() - (days - 1) * DAY;

  const locations = await prisma.location.findMany();
  const sellable = new Set(locations.filter((l) => l.countsAsSellable).map((l) => l.id));

  // One label per brand / type, ignoring case and punctuation ("NIKE" = "Nike" = "nike").
  const allNames = await prisma.product.findMany({ where: { isGiftCard: false }, select: { vendor: true, productType: true } });
  const vendorLabels = canonicalLabels(allNames.map((n) => n.vendor));
  const typeLabels = canonicalLabels(allNames.map((n) => n.productType));

  const snapshot = new Map<string, any>();
  let variantCount = 0, productCount = 0, styleCount = 0;
  let cursor: string | undefined;

  // Styles are processed in pages so memory stays small on a 512 MB host. Each page's rows
  // are swapped in one transaction, so screens always see whole styles (never empty tables).
  for (;;) {
    const products = await prisma.product.findMany({
      where: { isGiftCard: false },
      orderBy: { id: "asc" },
      take: PAGE,
      ...(cursor ? { skip: 1, cursor: { id: cursor } } : {}),
      include: { variants: { where: { tracked: true }, include: { levels: true, movements: true } } },
    });
    if (!products.length) break;
    cursor = products[products.length - 1].id;

    const variantRows: Prisma.VariantMetricCreateManyInput[] = [];
    const productRows: Prisma.ProductMetricCreateManyInput[] = [];
    const styleInputs: any[] = [];
    const styleProducts: any[] = [];

    for (const p of products) {
      const tags: string[] = JSON.parse(p.tags || "[]");
      if (tags.includes(settings.excludeTag)) continue;
      const hasSizes = p.variants.some((v) => v.size);

      // Pre-release and the age clock are decided per style (first sale or publish, whichever first).
      let firstSale: Date | null = null;
      for (const v of p.variants)
        for (const m of v.movements)
          if (m.kind === "sold" && (!firstSale || m.date < firstSale)) firstSale = m.date;
      const preRelease = isPreRelease({
        status: p.status, publishedAt: p.publishedAt, createdAt: p.createdAt,
        hasAnySale: !!firstSale, today, maxDays: settings.preReleaseMaxDays,
      });
      // The publish date only starts the clock when it was a real launch (published within the
      // pre-release window). A republish of old, never-sold stock must not reset its age.
      const launch = p.publishedAt && p.publishedAt.getTime() - p.createdAt.getTime() <= settings.preReleaseMaxDays * DAY ? p.publishedAt : null;
      const clockStart = clockStartFor(firstSale, launch);
      const vendor = labelFor(vendorLabels, p.vendor);
      const productType = labelFor(typeLabels, p.productType);
      styleProducts.push({ id: p.id, title: p.title, vendor, productType, status: p.status, preRelease });

      const expected = new Set<string>();
      const inStockByLoc = new Map<string, Set<string>>();
      const onHandByLoc = new Map<string, number>();
      const costByLoc = new Map<string, number>();

      for (const v of p.variants) {
        const levels = v.levels;
        // "All sellable locations": zero out negatives per location before adding up.
        const sellLevels = levels.filter((l) => sellable.has(l.locationId));
        const onHandAll = sellLevels.reduce((a, l) => a + Math.max(l.onHand, 0), 0);
        const availAll = sellLevels.reduce((a, l) => a + Math.max(l.available, 0), 0);
        const sellMoves = v.movements.filter((m) => sellable.has(m.locationId));

        const layers = receiptLayers(sellMoves, onHandAll, v.createdAt);
        const age = summarizeLayers(layers, today, clockStart);
        const ageDays = preRelease ? null : age.weightedAgeDays;
        const oldestAgeDays = preRelease ? null : age.oldestAgeDays;

        // A size counts toward the run if it has a SKU/UPC, any stock or sales history, or stock now.
        const everStocked = v.movements.length > 0 || levels.some((l) => l.onHand > 0);
        if (hasSizes && (v.sku || v.barcode || everStocked)) expected.add(v.id);

        const scopes = [
          { locationId: ALL, onHand: onHandAll, available: availAll, ms: sellMoves },
          ...levels.map((l) => ({
            locationId: l.locationId,
            onHand: l.onHand,
            available: l.available,
            ms: v.movements.filter((m) => m.locationId === l.locationId),
          })),
        ];

        for (const s of scopes) {
          const sold28 = sumSold(s.ms, since(28));
          const sold30 = sumSold(s.ms, since(30));
          const sold60 = sumSold(s.ms, since(60));
          const sold90 = sumSold(s.ms, since(90));
          const soldDead = sumSold(s.ms, since(settings.deadStockDays));
          if (s.onHand === 0 && s.available === 0 && sold90 === 0) continue; // nothing to report

          const units = Math.max(s.onHand, 0);
          const costCents = units * (v.unitCostCents ?? 0);
          const retailCents = units * v.priceCents;
          const weeksOfSupply = sold28 > 0 ? Math.max(s.available, 0) / (sold28 / 4) : null;
          // Age layers are tracked chain-wide; a single location gets the same age spread, scaled to its units.
          const scale = age.units > 0 ? units / age.units : 0;
          const bandUnits = preRelease ? {} : Object.fromEntries(AGE_BANDS.map((b) => [b, +(age.bandUnits[b] * scale).toFixed(3)]));
          const estimatedUnits = Math.round(age.estimatedUnits * scale);
          const isDead = !preRelease && units > 0 && soldDead === 0 && ageDays !== null && ageDays > settings.deadStockMinAgeDays;

          variantRows.push({
            variantId: v.id,
            locationId: s.locationId,
            onHand: s.onHand,
            available: s.available,
            costCents,
            retailCents,
            sold28, sold30, sold60, sold90,
            soldDeadWindow: soldDead,
            sellThrough30: sellThrough(sold30, s.onHand),
            sellThrough60: sellThrough(sold60, s.onHand),
            sellThrough90: sellThrough(sold90, s.onHand),
            weeksOfSupply,
            stockCycleStart: units > 0 && layers.length ? layers[0].date : null,
            ageDays: units > 0 ? ageDays : null,
            ageEstimated: units > 0 && age.units > 0 ? age.estimatedUnits / age.units >= 0.5 : false,
            oldestAgeDays: units > 0 ? oldestAgeDays : null,
            bandUnits: JSON.stringify(bandUnits),
            estimatedUnits,
            agingBucket: agingBucket(ageDays, units > 0, preRelease && units > 0),
            isDead,
            isStockout: s.available <= 0 && sold28 >= settings.stockoutMinSold28,
            isLowStock: s.available > 0 && weeksOfSupply !== null && weeksOfSupply < settings.lowStockWeeks,
            computedAt: now,
          });
          styleInputs.push({
            productId: p.id, locationId: s.locationId, unitCostCents: v.unitCostCents, priceCents: v.priceCents,
            onHand: s.onHand, available: s.available, costCents, retailCents, sold28, sold30, sold90,
            soldDeadWindow: soldDead, ageDays: units > 0 ? ageDays : null, oldestAgeDays: units > 0 ? oldestAgeDays : null,
            estimatedUnits, bandUnits,
            isStockout: s.available <= 0 && sold28 >= settings.stockoutMinSold28,
            isLowStock: s.available > 0 && weeksOfSupply !== null && weeksOfSupply < settings.lowStockWeeks,
          });

          if (s.available > 0) {
            const set = inStockByLoc.get(s.locationId) ?? new Set<string>();
            set.add(v.id);
            inStockByLoc.set(s.locationId, set);
          }
          onHandByLoc.set(s.locationId, (onHandByLoc.get(s.locationId) ?? 0) + units);
          costByLoc.set(s.locationId, (costByLoc.get(s.locationId) ?? 0) + costCents);

          // Daily rollup for trend charts
          const key = `${s.locationId}|${vendor}|${productType}`;
          const snap = snapshot.get(key) ?? {
            date: today, locationId: s.locationId, vendor, productType,
            onHand: 0, costCents: 0, retailCents: 0, agedCostCents: 0, deadCostCents: 0,
          };
          snap.onHand += units;
          snap.costCents += costCents;
          snap.retailCents += retailCents;
          snap.agedCostCents += Math.round(((bandUnits as any)["91-180"] ?? 0) * (v.unitCostCents ?? 0) + ((bandUnits as any)["180+"] ?? 0) * (v.unitCostCents ?? 0));
          if (isDead) snap.deadCostCents += costCents;
          snapshot.set(key, snap);
        }
      }

      for (const [locationId, onHand] of onHandByLoc) {
        const inStock = [...(inStockByLoc.get(locationId) ?? [])].filter((id) => expected.has(id)).length;
        productRows.push({
          productId: p.id,
          locationId,
          expectedSizes: expected.size,
          inStockSizes: inStock,
          brokenRun:
            hasSizes && onHand > 0 && expected.size >= settings.brokenRunMinSizes && inStock / expected.size < settings.brokenRunThreshold,
          onHand,
          costCents: costByLoc.get(locationId) ?? 0,
          computedAt: now,
        });
      }
    }

    const styles = buildStyleRows(styleProducts, styleInputs, productRows, settings.deadStockMinAgeDays);
    const styleData = styles.map(({ id, bandCostCents, ...r }) => ({
      productId: id, ...r, bandCostCents: JSON.stringify(bandCostCents), computedAt: now,
    }));

    // Swap this page's rows in one transaction.
    const ids = products.map((p) => p.id);
    await prisma.$transaction([
      prisma.variantMetric.deleteMany({ where: { variant: { productId: { in: ids } } } }),
      prisma.productMetric.deleteMany({ where: { productId: { in: ids } } }),
      prisma.styleRow.deleteMany({ where: { productId: { in: ids } } }),
      ...chunks(variantRows).map((data) => prisma.variantMetric.createMany({ data })),
      ...chunks(productRows).map((data) => prisma.productMetric.createMany({ data })),
      ...chunks(styleData).map((data) => prisma.styleRow.createMany({ data })),
    ]);
    variantCount += variantRows.length;
    productCount += productRows.length;
    styleCount += styleData.length;
    if (products.length < PAGE) break;
  }

  // Remove rows for products that were deleted or are now excluded.
  await prisma.$transaction([
    prisma.variantMetric.deleteMany({ where: { computedAt: { lt: now } } }),
    prisma.productMetric.deleteMany({ where: { computedAt: { lt: now } } }),
    prisma.styleRow.deleteMany({ where: { computedAt: { lt: now } } }),
  ]);

  await prisma.dailySnapshot.deleteMany({ where: { date: today } });
  for (const data of chunks([...snapshot.values()])) await prisma.dailySnapshot.createMany({ data });

  bumpCacheVersion();
  return { styleRows: styleCount, variantMetrics: variantCount, productMetrics: productCount, snapshotRows: snapshot.size };
}
