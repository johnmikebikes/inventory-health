// Pure aging logic (no database), so it can be unit-tested.
//
// Age model: FIFO receipt layers per variant. Every receipt adds a layer; sales and
// negative adjustments use up the oldest layers first. What's left IS the age of the
// stock on hand, so a restocked core style is young even if it never sells out.

/** Inventory adjustment history in this store starts in 2024. */
export const HISTORY_START = "2024-01-01";
const historyStart = new Date(`${HISTORY_START}T00:00:00.000Z`);
const DAY = 86_400_000;

/**
 * Movement kinds (from ShopifyQL inventory_adjustment_history):
 *  received  = adjustment with the "Received" reason (exact receipt)
 *  initial   = initial_adjustment adding units (first stock for a new variant)
 *  stock_in  = correction / manual_adjustment / count adding units (inferred receipt)
 *  returned  = restock to available (customer return)
 *  sold      = order_fulfilled (units leaving committed)
 *  adjust_out = correction / manual / count / damaged / shrinkage removing units
 */
export type Movement = { locationId: string; date: Date; kind: string; qty: number };

export type Confidence = "exact" | "inferred" | "estimated";
export type Layer = { date: Date; qty: number; confidence: Confidence };

export const AGE_BANDS = ["0-30", "31-60", "61-90", "91-180", "180+"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];

export function agingBucket(ageDays: number | null, hasStock: boolean, preRelease: boolean): string {
  if (preRelease) return "pre-release";
  if (!hasStock || ageDays === null) return "no-stock";
  return band(ageDays);
}

export function band(ageDays: number): AgeBand {
  if (ageDays <= 30) return "0-30";
  if (ageDays <= 60) return "31-60";
  if (ageDays <= 90) return "61-90";
  if (ageDays <= 180) return "91-180";
  return "180+";
}

const INFLOW = new Set(["received", "initial", "stock_in", "returned"]);
const OUTFLOW = new Set(["sold", "adjust_out"]);

/**
 * Builds the receipt layers that make up today's on-hand.
 *
 * 1. Back-calculate the opening balance (on hand before recorded history) and give it a
 *    layer dated at the variant's created date (estimated if that's before history began).
 * 2. Walk the days in order: inflows add layers, outflows consume the oldest layers.
 *    Outflows with nothing left create a "debt" that later inflows pay off first.
 * 3. Reconcile with today's actual on-hand: trim the oldest layers if we have too much
 *    (unrecorded shrink or transfer out), or add an estimated layer if too little.
 */
export function receiptLayers(movements: Movement[], onHandNow: number, variantCreatedAt: Date): Layer[] {
  const onHand = Math.max(onHandNow, 0);
  const byDay = new Map<number, { ins: { qty: number; confidence: Confidence }[]; out: number }>();
  let net = 0;
  for (const m of movements) {
    if (!INFLOW.has(m.kind) && !OUTFLOW.has(m.kind)) continue;
    const t = m.date.getTime();
    const d = byDay.get(t) ?? { ins: [], out: 0 };
    if (INFLOW.has(m.kind)) {
      d.ins.push({ qty: m.qty, confidence: m.kind === "received" ? "exact" : "inferred" });
      net += m.qty;
    } else {
      d.out += m.qty;
      net -= m.qty;
    }
    byDay.set(t, d);
  }

  const layers: Layer[] = [];
  const createdConfidence: Confidence = variantCreatedAt < historyStart ? "estimated" : "inferred";
  const opening = onHand - net;
  if (opening > 0) layers.push({ date: variantCreatedAt, qty: opening, confidence: createdConfidence });

  let debt = 0;
  const consume = (qty: number) => {
    let left = qty;
    while (left > 0 && layers.length) {
      const take = Math.min(left, layers[0].qty);
      layers[0].qty -= take;
      left -= take;
      if (layers[0].qty === 0) layers.shift();
    }
    debt += left;
  };

  for (const t of [...byDay.keys()].sort((a, b) => a - b)) {
    const d = byDay.get(t)!;
    for (const i of d.ins) {
      let qty = i.qty;
      const pay = Math.min(debt, qty);
      debt -= pay;
      qty -= pay;
      if (qty > 0) layers.push({ date: new Date(t), qty, confidence: i.confidence });
    }
    if (d.out > 0) consume(d.out);
  }

  // Reconcile with what's actually on hand.
  let total = layers.reduce((a, l) => a + l.qty, 0);
  while (total > onHand && layers.length) {
    const take = Math.min(total - onHand, layers[0].qty);
    layers[0].qty -= take;
    total -= take;
    if (layers[0].qty === 0) layers.shift();
  }
  if (total < onHand) layers.unshift({ date: variantCreatedAt, qty: onHand - total, confidence: "estimated" });
  return layers;
}

export type AgeSummary = {
  units: number;
  weightedAgeDays: number | null; // units-weighted average age
  oldestAgeDays: number | null;
  newestAgeDays: number | null;
  bandUnits: Record<AgeBand, number>;
  estimatedUnits: number; // units whose age is a fallback guess
  exactUnits: number;
};

/**
 * Summarizes layers as of `today`. `clockStart` is when the style started selling
 * (first sale or online publish, whichever came first): stock can't be older than that.
 */
export function summarizeLayers(layers: Layer[], today: Date, clockStart: Date | null): AgeSummary {
  const bandUnits = Object.fromEntries(AGE_BANDS.map((b) => [b, 0])) as Record<AgeBand, number>;
  let units = 0, weighted = 0, estimatedUnits = 0, exactUnits = 0;
  let oldest: number | null = null, newest: number | null = null;
  for (const l of layers) {
    if (l.qty <= 0) continue;
    const start = clockStart && clockStart > l.date ? clockStart : l.date;
    const age = Math.max(0, Math.floor((today.getTime() - start.getTime()) / DAY));
    units += l.qty;
    weighted += age * l.qty;
    bandUnits[band(age)] += l.qty;
    if (l.confidence === "estimated") estimatedUnits += l.qty;
    if (l.confidence === "exact") exactUnits += l.qty;
    oldest = oldest === null ? age : Math.max(oldest, age);
    newest = newest === null ? age : Math.min(newest, age);
  }
  return {
    units,
    weightedAgeDays: units ? Math.round(weighted / units) : null,
    oldestAgeDays: oldest,
    newestAgeDays: newest,
    bandUnits,
    estimatedUnits,
    exactUnits,
  };
}

/**
 * Pre-release: nothing has ever sold and it's either a draft, or unpublished and created
 * recently (stock that sits before a drop). Old unpublished stock with no sales is NOT
 * pre-release; it's stuck and should age.
 */
export function isPreRelease(p: {
  status: string;
  publishedAt: Date | null;
  createdAt: Date;
  hasAnySale: boolean;
  today: Date;
  maxDays: number;
}): boolean {
  if (p.hasAnySale || p.status === "ARCHIVED") return false;
  if (p.status === "DRAFT") return true;
  return !p.publishedAt && p.today.getTime() - p.createdAt.getTime() <= p.maxDays * DAY;
}

/** When the age clock starts: the first sale or the online publish date, whichever is first. */
export function clockStartFor(firstSale: Date | null, publishedAt: Date | null): Date | null {
  if (firstSale && publishedAt) return firstSale < publishedAt ? firstSale : publishedAt;
  return firstSale ?? publishedAt;
}
