import prisma from "../db.server";
import { gql, toCents, type AdminClient } from "./admin.server";
import { getProductRows } from "./products.server";
import { getMarkdownSettings } from "./settings.server";
import { priceChange, suggest, type MarkdownSettings, type Suggestion } from "./markdown";
import type { Filters } from "./filters.server";
import type { ProductRow } from "./types";

const fmt = (cents: number) => (cents / 100).toFixed(2);

/** The % a line gets: the batch-wide % if one was set, otherwise its style's suggested step. */
export const percentFor = (batchPercent: number, tier: number, s: MarkdownSettings) =>
  batchPercent > 0 ? batchPercent : s.tierPercents[Math.max(1, Math.min(3, tier)) - 1];

// ---------- Suggestions ----------

export async function getSuggestions(filters: Filters) {
  const s = await getMarkdownSettings();
  const today = new Date();
  // Markdowns change chain-wide prices, so suggestions always use all sellable locations.
  const rows = (await getProductRows({ ...filters, locationId: "ALL" })).filter((r) => r.onHand > 0);
  const ids = rows.map((r) => r.id);
  const [watch, states, tagRows] = await Promise.all([
    prisma.watchlistItem.findMany({ select: { productId: true } }),
    prisma.markdownState.findMany({ where: { productId: { in: ids } } }),
    prisma.product.findMany({ where: { id: { in: ids } }, select: { id: true, tags: true } }),
  ]);
  const watched = new Set(watch.map((w) => w.productId));
  const stateBy = new Map(states.map((x) => [x.productId, x]));
  const tagsBy = new Map(tagRows.map((t) => [t.id, JSON.parse(t.tags || "[]") as string[]]));

  const out: (Suggestion & { row: ProductRow })[] = rows.map((r) => {
    const st = stateBy.get(r.id);
    const sug = suggest(
      r,
      { tags: tagsBy.get(r.id) ?? [], watchlisted: watched.has(r.id), last: st ? { tier: st.tier, appliedAt: st.lastAppliedAt } : null },
      s,
      today,
    );
    return { ...sug, row: r };
  });
  out.sort((a, b) => b.stakeCents - a.stakeCents || b.row.costCents - a.row.costCents);
  return { settings: s, suggestions: out };
}

// ---------- Draft batches ----------

/**
 * Creates a draft batch for the chosen styles. percent = 0 means "use each style's suggested step".
 * Prices here come from last night's data, for the preview; apply re-reads live prices.
 */
export async function createDraftBatch(input: {
  productIds: string[];
  percent: number;
  createdBy: string | null;
  filters: Filters;
}) {
  const s = await getMarkdownSettings();
  const { suggestions } = await getSuggestions({ ...input.filters, vendor: null, productType: null });
  const sugBy = new Map(suggestions.map((x) => [x.productId, x]));
  const variants = await prisma.variant.findMany({
    where: { productId: { in: input.productIds }, tracked: true },
    include: { product: { select: { title: true } } },
  });
  // Flag styles already sitting in another unapplied draft (applying both would be caught later, but say so now).
  const otherDrafts = new Set(
    (await prisma.markdownLine.findMany({
      where: { productId: { in: input.productIds }, batch: { status: "draft" } },
      select: { productId: true },
      distinct: ["productId"],
    })).map((l) => l.productId),
  );
  const batch = await prisma.markdownBatch.create({
    data: { status: "draft", percent: input.percent, rounding: s.rounding, createdBy: input.createdBy },
  });
  const lines = [];
  for (const v of variants) {
    const sug = sugBy.get(v.productId);
    const tier = sug?.tier || 1; // a held style added by hand starts at step 1
    const pctFor = percentFor(input.percent, tier, s);
    const pc = priceChange(v.priceCents, v.compareAtCents, v.unitCostCents, pctFor, s.rounding, s.marginFloorPct, { offOriginal: input.percent === 0 });
    lines.push({
      batchId: batch.id,
      productId: v.productId,
      variantId: v.id,
      title: v.product.title,
      variantTitle: v.title,
      tier,
      costCents: v.unitCostCents,
      oldPriceCents: v.priceCents,
      oldCompareCents: v.compareAtCents,
      newPriceCents: pc.ok ? pc.newPriceCents : v.priceCents,
      newCompareCents: pc.ok ? pc.newCompareCents : v.compareAtCents,
      status: pc.ok ? "pending" : "skipped",
      message: pc.ok ? [pc.flooredAtMargin ? "Held at margin floor" : null, otherDrafts.has(v.productId) ? "Also in another draft" : null].filter(Boolean).join("; ") || null : pc.reason,
    });
  }
  if (lines.length) await prisma.markdownLine.createMany({ data: lines });
  return batch.id;
}

/** Recomputes a draft's prices with a new % (0 = each style's suggested step). */
export async function repriceDraft(batchId: string, percent: number) {
  const s = await getMarkdownSettings();
  const batch = await prisma.markdownBatch.findUnique({ where: { id: batchId }, include: { lines: true } });
  if (!batch || batch.status !== "draft") return;
  await prisma.markdownBatch.update({ where: { id: batchId }, data: { percent, rounding: s.rounding } });
  for (const l of batch.lines) {
    const pc = priceChange(l.oldPriceCents, l.oldCompareCents, l.costCents, percentFor(percent, l.tier, s), s.rounding, s.marginFloorPct, { offOriginal: percent === 0 });
    await prisma.markdownLine.update({
      where: { id: l.id },
      data: {
        newPriceCents: pc.ok ? pc.newPriceCents : l.oldPriceCents,
        newCompareCents: pc.ok ? pc.newCompareCents : l.oldCompareCents,
        status: pc.ok ? "pending" : "skipped",
        message: pc.ok ? (pc.flooredAtMargin ? "Held at margin floor" : null) : pc.reason,
      },
    });
  }
}

// ---------- Apply / revert (background jobs) ----------

/** Price changes are off unless the server is explicitly set to MARKDOWNS_APPLY=on. */
export const applyEnabled = () => process.env.MARKDOWNS_APPLY === "on";
const OFF_MESSAGE = "Price changes are turned off for now. Drafts can be built, reviewed and exported, but not applied.";

let activeBatchId: string | null = null;

export function isBatchRunning() {
  return activeBatchId !== null;
}

const LIVE = `#graphql
  query LiveVariants($id: ID!) {
    product(id: $id) {
      id
      variants(first: 250) { nodes { id price compareAtPrice inventoryItem { unitCost { amount } } } }
    }
  }`;

const UPDATE = `#graphql
  mutation MarkDown($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants) {
      productVariants { id price compareAtPrice }
      userErrors { field message }
    }
  }`;

const TAGS_ADD = `#graphql
  mutation TagAdd($id: ID!, $tags: [String!]!) { tagsAdd(id: $id, tags: $tags) { userErrors { field message } } }`;
const TAGS_REMOVE = `#graphql
  mutation TagRemove($id: ID!, $tags: [String!]!) { tagsRemove(id: $id, tags: $tags) { userErrors { field message } } }`;

function groupByProduct<T extends { productId: string }>(lines: T[]) {
  const m = new Map<string, T[]>();
  for (const l of lines) (m.get(l.productId) ?? m.set(l.productId, []).get(l.productId)!).push(l);
  return m;
}

async function runJob(batchId: string, status: "applying" | "reverting", work: () => Promise<Record<string, number>>) {
  if (activeBatchId) throw new Error("Another markdown batch is being applied or reverted. Try again when it finishes.");
  activeBatchId = batchId;
  await prisma.markdownBatch.update({ where: { id: batchId }, data: { status, heartbeatAt: new Date(), error: null } });
  const beat = setInterval(() => {
    prisma.markdownBatch.update({ where: { id: batchId }, data: { heartbeatAt: new Date() } }).catch(() => null);
  }, 15_000);
  try {
    return await work();
  } finally {
    clearInterval(beat);
    activeBatchId = null;
  }
}

/**
 * Applies a draft. For each style it re-reads live prices from Shopify and:
 *  - skips any size whose price changed since the preview (staff repriced it, or another batch did),
 *  - records the exact new price on the line as "applying" BEFORE writing to Shopify,
 *  - writes price + compare-at, then marks the lines "applied", tags the product, and moves its step.
 * If the server dies mid-write, releaseStuckBatches() reconciles "applying" lines against Shopify.
 */
export async function applyBatch(admin: AdminClient, batchId: string, appliedBy: string | null) {
  if (!applyEnabled()) throw new Error(OFF_MESSAGE);
  const s = await getMarkdownSettings();
  const batch = await prisma.markdownBatch.findUnique({ where: { id: batchId }, include: { lines: true } });
  if (!batch || batch.status !== "draft") throw new Error("Only a draft batch can be applied.");
  const pending = batch.lines.filter((l) => l.status === "pending");

  return runJob(batchId, "applying", async () => {
    let applied = 0, skipped = 0, failed = 0;
    for (const [productId, lines] of groupByProduct(pending)) {
      const toWrite: { line: (typeof lines)[number]; price: number; compare: number }[] = [];
      try {
        const live = (await gql<any>(admin, LIVE, { id: productId })).product;
        const liveBy = new Map<string, any>((live?.variants?.nodes ?? []).map((v: any) => [v.id, v]));
        for (const l of lines) {
          const lv = liveBy.get(l.variantId);
          if (!lv) {
            await prisma.markdownLine.update({ where: { id: l.id }, data: { status: "skipped", message: "Size not found in Shopify (deleted, or the style has over 250 sizes)" } });
            skipped++;
            continue;
          }
          const livePrice = toCents(lv.price);
          const liveCompare = toCents(lv.compareAtPrice);
          if (livePrice !== l.oldPriceCents || (liveCompare ?? null) !== (l.oldCompareCents ?? null)) {
            await prisma.markdownLine.update({
              where: { id: l.id },
              data: { status: "skipped", message: `Price changed since the preview (now $${lv.price}). Rebuild the draft to include it.` },
            });
            skipped++;
            continue;
          }
          const cost = toCents(lv.inventoryItem?.unitCost?.amount) ?? l.costCents;
          const pc = priceChange(livePrice!, liveCompare, cost, percentFor(batch.percent, l.tier, s), batch.rounding as any, s.marginFloorPct, { offOriginal: batch.percent === 0 });
          if (!pc.ok) {
            await prisma.markdownLine.update({ where: { id: l.id }, data: { status: "skipped", message: pc.reason } });
            skipped++;
            continue;
          }
          // Record what we're about to write, before writing it.
          await prisma.markdownLine.update({
            where: { id: l.id },
            data: {
              status: "applying", costCents: cost, newPriceCents: pc.newPriceCents, newCompareCents: pc.newCompareCents,
              message: pc.flooredAtMargin ? "Held at margin floor" : null,
            },
          });
          toWrite.push({ line: l, price: pc.newPriceCents, compare: pc.newCompareCents });
        }
        if (!toWrite.length) continue;

        const res = await gql<any>(admin, UPDATE, {
          productId,
          variants: toWrite.map((w) => ({ id: w.line.variantId, price: fmt(w.price), compareAtPrice: fmt(w.compare) })),
        });
        const errs = res.productVariantsBulkUpdate?.userErrors ?? [];
        if (errs.length) throw new Error(errs.map((e: any) => e.message).join("; "));

        const now = new Date();
        await prisma.markdownLine.updateMany({ where: { id: { in: toWrite.map((w) => w.line.id) } }, data: { status: "applied", appliedAt: now } });
        applied += toWrite.length;
        const tier = Math.max(...toWrite.map((w) => w.line.tier), 1);
        await prisma.markdownState.upsert({
          where: { productId },
          create: { productId, tier, lastBatchId: batchId, lastAppliedAt: now },
          update: { tier, lastBatchId: batchId, lastAppliedAt: now },
        });
        if (s.saleTag) await gql<any>(admin, TAGS_ADD, { id: productId, tags: [s.saleTag] }).catch(() => null);
        // Keep our copy in step so screens show the new price before the nightly sync.
        for (const w of toWrite) {
          await prisma.variant.update({ where: { id: w.line.variantId }, data: { priceCents: w.price, compareAtCents: w.compare } }).catch(() => null);
        }
      } catch (e: any) {
        // Nothing was written for this style if the mutation itself failed; lines go back to failed.
        const ids = toWrite.length ? toWrite.map((w) => w.line.id) : lines.map((l) => l.id);
        failed += ids.length;
        await prisma.markdownLine.updateMany({
          where: { id: { in: ids }, status: { in: ["pending", "applying"] } },
          data: { status: "failed", message: String(e?.message ?? e).slice(0, 300) },
        });
      }
    }
    const status = failed && !applied ? "failed" : failed ? "partial" : applied ? "applied" : "failed";
    await prisma.markdownBatch.update({
      where: { id: batchId },
      data: { status, appliedAt: new Date(), appliedBy, error: applied || failed ? null : "Nothing was applied (every size was skipped).", stats: JSON.stringify({ applied, skipped, failed }) },
    });
    return { applied, skipped, failed };
  });
}

/**
 * Reverts an applied batch: restores the old price and compare-at, but only where the live
 * price is still the one we set (anything changed since is left alone and reported).
 */
export async function revertBatch(admin: AdminClient, batchId: string) {
  if (!applyEnabled()) throw new Error(OFF_MESSAGE);
  const s = await getMarkdownSettings();
  const batch = await prisma.markdownBatch.findUnique({ where: { id: batchId }, include: { lines: true } });
  if (!batch || !["applied", "partial"].includes(batch.status)) throw new Error("Only an applied batch can be reverted.");
  const applied = batch.lines.filter((l) => l.status === "applied");

  return runJob(batchId, "reverting", async () => {
    let reverted = 0, kept = 0, failed = 0;
    for (const [productId, lines] of groupByProduct(applied)) {
      try {
        const live = (await gql<any>(admin, LIVE, { id: productId })).product;
        const liveBy = new Map<string, any>((live?.variants?.nodes ?? []).map((v: any) => [v.id, v]));
        const updates: { id: string; price: string; compareAtPrice: string | null }[] = [];
        for (const l of lines) {
          const lv = liveBy.get(l.variantId);
          if (!lv || toCents(lv.price) !== l.newPriceCents || (toCents(lv.compareAtPrice) ?? null) !== (l.newCompareCents ?? null)) {
            await prisma.markdownLine.update({ where: { id: l.id }, data: { status: "revert_skipped", message: lv ? `Price changed since (now $${lv.price}); left as is` : "Variant no longer exists" } });
            kept++;
            continue;
          }
          updates.push({ id: l.variantId, price: fmt(l.oldPriceCents), compareAtPrice: l.oldCompareCents ? fmt(l.oldCompareCents) : null });
        }
        if (updates.length) {
          const res = await gql<any>(admin, UPDATE, { productId, variants: updates });
          const errs = res.productVariantsBulkUpdate?.userErrors ?? [];
          if (errs.length) throw new Error(errs.map((e: any) => e.message).join("; "));
          for (const u of updates) {
            await prisma.markdownLine.updateMany({ where: { batchId, variantId: u.id }, data: { status: "reverted" } });
            await prisma.variant.update({ where: { id: u.id }, data: { priceCents: toCents(u.price) ?? undefined, compareAtCents: toCents(u.compareAtPrice) } }).catch(() => null);
          }
          reverted += updates.length;
        }
        const state = await prisma.markdownState.findUnique({ where: { productId } });
        if (state?.lastBatchId === batchId) {
          // Step back to the previous markdown of this style, if there was one; otherwise it's full price again.
          const prev = await prisma.markdownLine.findFirst({
            where: { productId, status: "applied", batchId: { not: batchId } },
            orderBy: { appliedAt: "desc" },
          });
          if (prev?.appliedAt) {
            await prisma.markdownState.update({ where: { productId }, data: { tier: Math.max(prev.tier, 1), lastBatchId: prev.batchId, lastAppliedAt: prev.appliedAt } });
          } else {
            await prisma.markdownState.delete({ where: { productId } });
            if (s.saleTag) await gql<any>(admin, TAGS_REMOVE, { id: productId, tags: [s.saleTag] }).catch(() => null);
          }
        }
      } catch (e: any) {
        failed += lines.length;
        await prisma.markdownLine.updateMany({ where: { id: { in: lines.map((l) => l.id) } }, data: { message: `Revert failed: ${String(e?.message ?? e).slice(0, 250)}` } });
      }
    }
    await prisma.markdownBatch.update({
      where: { id: batchId },
      data: { status: failed ? "partial" : "reverted", revertedAt: new Date(), stats: JSON.stringify({ reverted, kept, failed }) },
    });
    return { reverted, kept, failed };
  });
}

/**
 * Finds batches cut off by a restart. Lines caught mid-write ("applying") are checked against
 * Shopify: if the live price is the one we set, they're marked applied; otherwise failed.
 */
export async function releaseStuckBatches(admin?: AdminClient) {
  const stuck = await prisma.markdownBatch.findMany({ where: { status: { in: ["applying", "reverting"] } } });
  for (const b of stuck) {
    if (b.id === activeBatchId) continue;
    const beat = (b.heartbeatAt ?? b.createdAt).getTime();
    if (Date.now() - beat < 2 * 60_000) continue;
    const midWrite = await prisma.markdownLine.findMany({ where: { batchId: b.id, status: "applying" } });
    if (midWrite.length && !admin) continue; // reconcile on the batch page, where we can reach Shopify
    for (const [productId, lines] of groupByProduct(midWrite)) {
      const live = (await gql<any>(admin!, LIVE, { id: productId }).catch(() => null))?.product;
      const liveBy = new Map<string, any>((live?.variants?.nodes ?? []).map((v: any) => [v.id, v]));
      for (const l of lines) {
        const lv = liveBy.get(l.variantId);
        const done = lv && toCents(lv.price) === l.newPriceCents;
        await prisma.markdownLine.update({
          where: { id: l.id },
          data: done ? { status: "applied", appliedAt: new Date() } : { status: "failed", message: "Interrupted before Shopify was updated" },
        });
      }
    }
    await prisma.markdownBatch.update({
      where: { id: b.id },
      data: { status: "partial", error: "Interrupted by a server restart. Every line below shows what actually happened in Shopify; applied lines can be reverted." },
    });
  }
}
