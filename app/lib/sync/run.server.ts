import prisma from "../../db.server";
import { readableError, type AdminClient } from "../admin.server";
import { computeMetrics } from "../metrics.server";
import { isRecomputing } from "../lock.server";
import { syncLocations, syncProducts, syncVariantsAndLevels } from "./catalog.server";
import { movementWindow, syncMovements } from "./movements.server";
import { ensureLocationViews } from "../views.server";
import { assertRightStore } from "./removal";

const STALE_MS = 15 * 60 * 1000; // no heartbeat for 15 minutes = the sync died

// The sync this server process is running right now (if any). A "running" row
// in the database that isn't ours was cut off by a restart or redeploy.
let activeRunId: string | null = null;
let starting = false; // guards two clicks racing to start a sync

export async function isSyncRunning() {
  const running = await prisma.syncRun.findMany({ where: { status: "running" } });
  let alive = false;
  for (const r of running) {
    const beat = (r.heartbeatAt ?? r.startedAt).getTime();
    if (r.id === activeRunId && beat > Date.now() - STALE_MS) {
      alive = true;
    } else {
      await prisma.syncRun.update({
        where: { id: r.id },
        data: { status: "failed", finishedAt: new Date(), error: "Interrupted (the server restarted or redeployed). Click Sync now to run it again." },
      });
    }
  }
  return alive;
}

/** Full nightly sync: catalog + stock, movements, then metrics. Safe to call twice; the second call is skipped. */
export async function runFullSync(admin: AdminClient, shop: string) {
  if (starting || activeRunId || (await isSyncRunning())) return { skipped: true };
  starting = true;
  let run;
  try {
    run = await prisma.syncRun.create({ data: { kind: "full", status: "running", heartbeatAt: new Date() } });
    activeRunId = run.id;
  } finally {
    starting = false;
  }
  // Heartbeat every minute, even during long waits (Shopify exports, the final calculation).
  const beat = setInterval(() => {
    prisma.syncRun.update({ where: { id: run.id }, data: { heartbeatAt: new Date() } }).catch(() => null);
  }, 60_000);
  const stats: Record<string, unknown> = {};
  // Progress shown in the app's Sync bar, e.g. "Step 4 of 5: Inventory history, Mar 2025".
  let lastWrite = 0;
  const progress = async (step: number, label: string, force = false) => {
    stats.progress = `Step ${step} of 5: ${label}`;
    if (!force && Date.now() - lastWrite < 3000) return;
    lastWrite = Date.now();
    await prisma.syncRun.update({ where: { id: run.id }, data: { stats: JSON.stringify(stats), heartbeatAt: new Date() } }).catch(() => null);
  };
  try {
    assertRightStore(shop, process.env.SHOP_DOMAIN);
    const now = new Date();
    await progress(1, "Locations", true);
    stats.locations = await syncLocations(admin, now);
    await ensureLocationViews();
    await progress(2, "Products (Shopify is preparing the export)", true);
    Object.assign(stats, await syncProducts(admin, now, (n) => progress(2, `Products, ${n.toLocaleString("en-US")} so far`)));
    await progress(3, "Sizes and stock levels (Shopify is preparing the export)", true);
    Object.assign(stats, await syncVariantsAndLevels(admin, now, (n) => progress(3, `Sizes and stock levels, ${n.toLocaleString("en-US")} so far`)));
    const { since, until, backfill } = await movementWindow(now);
    stats.movementWindow = `${since.toISOString().slice(0, 10)}..${until.toISOString().slice(0, 10)}`;
    await progress(4, "Inventory history", true);
    Object.assign(stats, await syncMovements(admin, since, until, (label) => progress(4, `Inventory history, ${label}`), { backfill }));
    await progress(5, "Calculating age, sell-through and size runs", true);
    // If a settings recompute is running, wait for it, then run ours with the fresh data.
    for (let i = 0; isRecomputing() && i < 360; i++) await new Promise((r) => setTimeout(r, 5000));
    Object.assign(stats, await computeMetrics(now));
    delete stats.progress;
    await prisma.syncRun.update({
      where: { id: run.id },
      data: { status: "succeeded", finishedAt: new Date(), stats: JSON.stringify(stats) },
    });
    activeRunId = null;
    clearInterval(beat);
    return { skipped: false, stats };
  } catch (raw: any) {
    const e: any = await readableError(raw);
    await prisma.syncRun.update({
      where: { id: run.id },
      data: { status: "failed", finishedAt: new Date(), stats: JSON.stringify(stats), error: String(e?.stack ?? e) },
    });
    activeRunId = null;
    clearInterval(beat);
    throw e;
  }
}
