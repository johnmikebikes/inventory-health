// Markdown suggestions and price math. Pure (no database) so it can be unit-tested,
// because these numbers become real prices.

import type { ProductRow } from "./types";

export type MarkdownSettings = {
  tierPercents: [number, number, number]; // T1, T2, T3 % off
  minAgeDays: number; // T1 needs at least this units-weighted age
  t2AgeDays: number;
  t3AgeDays: number; // dead stock this old goes straight to T3
  maxSellThrough: number; // T1 only if 90-day sell-through is below this (0-1)
  holdWeeksOfSupply: number; // selling well enough: hold unless dead
  recentReceiptDays: number; // mostly-new stock: hold
  cooldownDays: number; // wait between steps
  marginFloorPct: number; // minimum margin on the new price, % of new price
  rounding: Rounding;
  limitedTag: string;
  excludedTags: string[];
  excludedVendors: string[];
  saleTag: string; // added to marked-down products (for a Sale collection); "" = off
};

export type Rounding = "99" | "00" | "none";

export const DEFAULT_MARKDOWN: MarkdownSettings = {
  tierPercents: [20, 30, 40],
  minAgeDays: 60,
  t2AgeDays: 120,
  t3AgeDays: 150,
  maxSellThrough: 0.4,
  holdWeeksOfSupply: 8,
  recentReceiptDays: 21,
  cooldownDays: 21,
  marginFloorPct: 15,
  rounding: "99",
  limitedTag: "limited",
  excludedTags: [],
  excludedVendors: [],
  saleTag: "ih-markdown",
};

export type StyleContext = {
  tags: string[];
  watchlisted: boolean;
  last: { tier: number; appliedAt: Date } | null;
};

export type Suggestion = {
  productId: string;
  tier: 0 | 1 | 2 | 3; // 0 = no markdown suggested
  percent: number;
  status: "suggest" | "hold" | "clearance";
  reasons: string[];
  blockers: string[];
  stakeCents: number; // aged cost at stake (sort key)
};

const DAY = 86_400_000;
const pct = (x: number) => `${Math.round(x * 100)}%`;

export function suggest(r: ProductRow, ctx: StyleContext, s: MarkdownSettings, today: Date): Suggestion {
  const reasons: string[] = [];
  const blockers: string[] = [];
  const age = r.ageDays ?? 0;
  const wos = r.weeksOfSupply;
  const lower = (x: string) => x.trim().toLowerCase();
  const tags = ctx.tags.map(lower);

  // What the numbers say
  if (r.ageDays !== null) reasons.push(`Avg age ${r.ageDays}d${r.ageEstimated ? " (est.)" : ""}`);
  if (r.costCents > 0 && r.agedCostCents > 0) reasons.push(`${pct(r.agedCostCents / r.costCents)} aged 90+`);
  if (r.sellThrough90 !== null) reasons.push(`Sell-through ${pct(r.sellThrough90)} (90d)`);
  reasons.push(r.sold90 === 0 ? "No sales in 90 days" : wos === null ? "No sales in 28 days" : `${wos >= 52 ? "52+" : wos.toFixed(1)} wks of supply`);
  if (r.brokenRun) reasons.push(`Broken run: ${r.inStockSizes} of ${r.expectedSizes} sizes`);

  // Which step it has earned
  let tier: 0 | 1 | 2 | 3 = 0;
  if ((r.isDead && age >= s.t3AgeDays) || (r.brokenRun && r.onHand <= 3 && age >= 90)) tier = 3;
  else if (age >= s.t2AgeDays) tier = 2;
  else if (age >= s.minAgeDays && (r.sellThrough90 ?? 0) < s.maxSellThrough && (wos === null || wos > 12)) tier = 1;

  // Ladder: if it was marked down before and still qualifies after the cooldown, take the next step.
  const daysSince = ctx.last ? Math.floor((today.getTime() - ctx.last.appliedAt.getTime()) / DAY) : null;
  let status: Suggestion["status"] = "suggest";
  if (ctx.last && daysSince !== null && daysSince >= s.cooldownDays && tier >= 1) {
    if (ctx.last.tier >= 3) {
      status = "clearance";
      reasons.push(`Already at step 3 for ${daysSince} days: consider clearance`);
      tier = 3;
    } else if (tier <= ctx.last.tier) {
      tier = (ctx.last.tier + 1) as 1 | 2 | 3;
      reasons.push(`Next step after ${daysSince} days at step ${ctx.last.tier}`);
    }
  }

  // Why not
  if (r.preRelease) blockers.push("Pre-release");
  if (ctx.watchlisted) blockers.push("Always-in-stock style");
  if (s.limitedTag && tags.includes(lower(s.limitedTag))) blockers.push(`Tagged "${s.limitedTag}"`);
  const exTag = s.excludedTags.find((t) => t && tags.includes(lower(t)));
  if (exTag) blockers.push(`Excluded tag "${exTag}"`);
  if (s.excludedVendors.some((v) => v && lower(v) === lower(r.vendor))) blockers.push(`Excluded brand (${r.vendor})`);
  if (ctx.last && daysSince !== null && daysSince < s.cooldownDays) blockers.push(`Marked down ${daysSince} days ago (cooldown ${s.cooldownDays})`);
  if (r.ageDays !== null && r.ageDays < s.recentReceiptDays) blockers.push(`Mostly received in the last ${s.recentReceiptDays} days`);
  if (wos !== null && wos < s.holdWeeksOfSupply && !r.isDead && tier < 3) blockers.push(`Selling fine (${wos.toFixed(1)} wks of supply)`);
  if (r.missingCost) blockers.push("Missing cost (can't check margin)");
  if (tier === 0 && !blockers.length) blockers.push("Doesn't meet any markdown step yet");

  return {
    productId: r.id,
    tier: blockers.length ? 0 : tier,
    percent: blockers.length || tier === 0 ? 0 : s.tierPercents[tier - 1],
    status: blockers.length || tier === 0 ? "hold" : status,
    reasons,
    blockers,
    stakeCents: r.agedCostCents || (r.isDead ? r.costCents : 0),
  };
}

/** Rounds a price in cents down to a .99 / .00 ending (never above the raw price). */
export function roundPrice(cents: number, rounding: Rounding): number {
  if (rounding === "none") return Math.round(cents);
  if (rounding === "00") return Math.floor(cents / 100) * 100;
  const c = Math.floor(cents / 100) * 100 + 99;
  return c <= cents ? c : c - 100;
}

/** Rounds up to the next .99 / .00 ending at or above `cents`. */
function roundUp(cents: number, rounding: Rounding): number {
  if (rounding === "none") return Math.ceil(cents);
  if (rounding === "00") return Math.ceil(cents / 100) * 100;
  const c = Math.floor(cents / 100) * 100 + 99;
  return c >= cents ? c : c + 100;
}

export type PriceChange =
  | { ok: true; newPriceCents: number; newCompareCents: number; flooredAtMargin: boolean; marginPct: number | null }
  | { ok: false; reason: string };

/**
 * New price for one variant.
 * - Steps are % off the ORIGINAL price: if it's already on sale (compare-at above price), step 2
 *   at 30% means 30% off the compare-at, not 30% off the sale price. A batch-wide manual % is
 *   taken off the current price.
 * - Compare-at stays a price we actually charged: the existing compare-at if already on sale,
 *   otherwise the current price.
 * - No cost means we can't check the margin, so the line is skipped.
 */
export function priceChange(
  oldPriceCents: number,
  oldCompareCents: number | null,
  costCents: number | null,
  percent: number,
  rounding: Rounding,
  marginFloorPct: number,
  opts: { offOriginal?: boolean } = {},
): PriceChange {
  if (oldPriceCents <= 0) return { ok: false, reason: "No current price" };
  if (percent <= 0 || percent >= 90) return { ok: false, reason: "Markdown % must be between 1 and 89" };
  if (costCents === null || costCents <= 0) return { ok: false, reason: "No cost in Shopify, so the margin can't be checked" };
  const onSale = !!oldCompareCents && oldCompareCents > oldPriceCents;
  const base = opts.offOriginal && onSale ? oldCompareCents! : oldPriceCents;
  let newPrice = roundPrice(base * (1 - percent / 100), rounding);
  let floored = false;
  const floor = roundUp(costCents / (1 - marginFloorPct / 100), rounding);
  if (newPrice < floor) {
    newPrice = floor;
    floored = true;
  }
  if (newPrice < 1) return { ok: false, reason: "Price would be below $0.01" };
  if (newPrice >= oldPriceCents)
    return { ok: false, reason: floored ? "Already at the margin floor" : onSale && opts.offOriginal ? "Already at or below this step" : "Rounding left no discount" };
  const compare = onSale ? oldCompareCents! : oldPriceCents;
  return { ok: true, newPriceCents: newPrice, newCompareCents: compare, flooredAtMargin: floored, marginPct: (newPrice - costCents) / newPrice };
}
