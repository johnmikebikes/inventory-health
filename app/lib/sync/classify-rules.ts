// Pure mapping of ShopifyQL adjustment rows to movement kinds (no database), so it can be tested.

export type Kind = "received" | "initial" | "stock_in" | "returned" | "sold" | "adjust_out";

export const REASONS = [
  "initial_adjustment", "correction", "manual_adjustment", "received", "cycle_count_available",
  "damaged", "shrinkage", "promotion", "order_fulfilled", "restock",
];

/** Maps one ShopifyQL row to a movement, or null if it isn't one we track. Transfers are never tracked. */
export function classify(reason: string, state: string, change: number): { kind: Kind; qty: number } | null {
  if (reason === "order_fulfilled") return state === "committed" && change < 0 ? { kind: "sold", qty: -change } : null;
  if (state !== "available" || change === 0) return null;
  if (reason === "restock") return change > 0 ? { kind: "returned", qty: change } : null;
  if (reason === "received") return change > 0 ? { kind: "received", qty: change } : { kind: "adjust_out", qty: -change };
  if (reason === "initial_adjustment") return change > 0 ? { kind: "initial", qty: change } : { kind: "adjust_out", qty: -change };
  if (["correction", "manual_adjustment", "cycle_count_available"].includes(reason))
    return change > 0 ? { kind: "stock_in", qty: change } : { kind: "adjust_out", qty: -change };
  if (["damaged", "shrinkage", "promotion"].includes(reason)) return change < 0 ? { kind: "adjust_out", qty: -change } : null;
  return null;
}

