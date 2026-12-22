// Rules for what a sync may delete. Deleting a product also deletes its sizes, stock and
// movement history, so nothing goes unless Shopify confirms it's gone.
// No database or Shopify imports here, so tests can load this file directly.

/** Shopify's answer for each ID, in the same order: the item, or null when it no longer exists. */
export type Lookup = (ids: string[]) => Promise<({ id: string } | null)[]>;

const LOOKUP_SIZE = 250; // Shopify's limit per request
const LOOKUP_GAP_MS = 250; // pause between lookups, so a big cleanup doesn't trip the rate limit
const MAX_RETRIES = 7;
const MISSED_SHARE = 0.01;
const MISSED_MIN = 25;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isRateLimit = (e: unknown) => /rate limit|throttl|429/i.test(e instanceof Error ? e.message : String(e));
const n = (x: number) => x.toLocaleString("en-US");

/** How many items an export may miss before we call it incomplete. */
export const missedLimit = (total: number) => Math.max(MISSED_MIN, Math.floor(total * MISSED_SHARE));

async function lookupWithRetry(lookup: Lookup, ids: string[], sleep: (ms: number) => Promise<void>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await lookup(ids);
    } catch (e) {
      if (!isRateLimit(e) || attempt >= MAX_RETRIES) throw e;
      await sleep(Math.min(60_000, 2000 * 2 ** attempt)); // 2s, 4s, 8s ... up to 60s
    }
  }
}

/**
 * Sorts the items an export didn't include into "gone" (Shopify says so; safe to delete) and
 * "missed" (still in Shopify; keep). Throws, so nothing is deleted, when the export looks incomplete.
 */
export async function confirmGone(
  { label, missing, received, total, lookup, sleep = realSleep }: {
    label: string; // "products", "sizes"
    missing: string[]; // IDs we have that the export didn't include
    received: number; // items the export did include
    total: number; // items we have, including the missing ones
    lookup: Lookup;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<{ gone: string[]; missed: string[] }> {
  const gone: string[] = [];
  const missed: string[] = [];
  if (!missing.length) return { gone, missed };
  if (received === 0) {
    throw new Error(`Shopify's export had no ${label}, but the app has ${n(total)}. No ${label} were deleted. Click Sync now to try again.`);
  }
  const limit = missedLimit(total);
  for (let i = 0; i < missing.length; i += LOOKUP_SIZE) {
    if (i) await sleep(LOOKUP_GAP_MS);
    const ids = missing.slice(i, i + LOOKUP_SIZE);
    const found = await lookupWithRetry(lookup, ids, sleep);
    if (found?.length !== ids.length) {
      throw new Error(`Shopify answered for ${n(found?.length ?? 0)} of ${n(ids.length)} ${label} when asked what was deleted. No ${label} were deleted.`);
    }
    ids.forEach((id, k) => {
      const item = found[k];
      if (item === null) gone.push(id);
      else if (item?.id === id) missed.push(id);
      else throw new Error(`Shopify's answer about deleted ${label} didn't match the question. No ${label} were deleted.`);
    });
    if (missed.length > limit) {
      throw new Error(
        `Shopify's export was incomplete: it had ${n(received)} ${label} and left out at least ${n(missed.length)} that still exist. No ${label} were deleted. Click Sync now to try again.`,
      );
    }
  }
  return { gone, missed };
}

/** Stock levels refresh every night and hold no history, so only a total blank is stopped. */
export function assertStockCameBack({ sizes, levels, existing }: { sizes: number; levels: number; existing: number }) {
  if (sizes > 0 && levels === 0 && existing > 0) {
    throw new Error(`Shopify's export had ${n(sizes)} sizes but no stock levels, and the app has ${n(existing)}. No stock was removed. Click Sync now to try again.`);
  }
}

/**
 * A normal night re-reads days we already have, so a blank answer means something went wrong.
 * Off during a history re-pull, where a week can rightly come back empty.
 */
export function assertMovementsCameBack(
  { rows, existing, backfill, since, until }: { rows: number; existing: number; backfill: boolean; since: string; until: string },
) {
  if (!backfill && rows === 0 && existing > 0) {
    throw new Error(`Shopify returned no inventory history for ${since} to ${until}, but the app has ${n(existing)} entries. They were kept. Click Sync now to try again.`);
  }
}

/** One database holds one store. Syncing another store would make every item here look deleted. */
export function assertRightStore(shop: string, expected: string | undefined) {
  if (expected && shop.toLowerCase() !== expected.toLowerCase()) {
    throw new Error(`This app is set up for ${expected}, so it won't sync ${shop}. Nothing was changed.`);
  }
}
