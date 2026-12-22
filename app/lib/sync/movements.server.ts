import prisma from "../../db.server";
import type { AdminClient } from "../admin.server";
import { shopifyql } from "../shopifyql.server";
import { HISTORY_START } from "../aging";

export { HISTORY_START };

const ROW_LIMIT = 5000;
const DAY = 86_400_000;
/** Bump when the set of reasons we store changes; forces a one-time full re-backfill. */
const MOVEMENTS_VERSION = 2;
const MARKER_KEY = "movements-backfill";

const ymd = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * DAY);
const parseDay = (s: string) => new Date(`${s.slice(0, 10)}T00:00:00.000Z`);

import { classify, REASONS, type Kind } from "./classify-rules";
import { assertMovementsCameBack } from "./removal";

function query(since: string, until: string, locationName?: string) {
  const reasons = REASONS.map((r) => `'${r}'`).join(", ");
  const loc = locationName ? ` AND inventory_location_name = '${locationName.replace(/'/g, "\\'")}'` : "";
  return `FROM inventory_adjustment_history
    SHOW inventory_adjustment_change
    WHERE inventory_change_reason IN (${reasons})
      AND inventory_state IN ('available', 'committed')${loc}
    GROUP BY day, product_variant_id, inventory_location_name, inventory_change_reason, inventory_state
    SINCE ${since} UNTIL ${until}
    ORDER BY day
    LIMIT ${ROW_LIMIT}`;
}

type Row = Record<string, string | number | null>;

async function fetchWindow(admin: AdminClient, since: Date, until: Date, locationNames: string[]): Promise<Row[]> {
  const rows = await shopifyql(admin, query(ymd(since), ymd(until)));
  if (rows.length < ROW_LIMIT) return rows;
  if (ymd(since) !== ymd(until)) {
    // Hit the cap: split the window so nothing is dropped.
    const mid = new Date(Math.floor((since.getTime() + until.getTime()) / 2 / DAY) * DAY);
    return [...(await fetchWindow(admin, since, mid, locationNames)), ...(await fetchWindow(admin, addDays(mid, 1), until, locationNames))];
  }
  // One very busy day (e.g. a full count): split it by location.
  const out: Row[] = [];
  for (const name of locationNames) {
    const part = await shopifyql(admin, query(ymd(since), ymd(until), name));
    if (part.length >= ROW_LIMIT) throw new Error(`More than ${ROW_LIMIT} adjustment rows on ${ymd(since)} at ${name}`);
    out.push(...part);
  }
  return out;
}

type Marker = { version: number; through: string | null };

async function readMarker(): Promise<Marker> {
  const row = await prisma.setting.findUnique({ where: { key: MARKER_KEY } });
  try {
    return row ? (JSON.parse(row.value) as Marker) : { version: 0, through: null };
  } catch {
    return { version: 0, through: null };
  }
}

async function writeMarker(m: Marker) {
  await prisma.setting.upsert({
    where: { key: MARKER_KEY },
    create: { key: MARKER_KEY, value: JSON.stringify(m) },
    update: { value: JSON.stringify(m) },
  });
}

/**
 * Re-pulls movements for [since, until] (inclusive), one week at a time, replacing what we
 * had for those days. After each week it records how far it got, so an interrupted
 * backfill resumes where it stopped instead of leaving a silent gap.
 */
export async function syncMovements(
  admin: AdminClient,
  since: Date,
  until: Date,
  onProgress?: (label: string) => unknown,
  { backfill = false } = {},
) {
  const variants = new Map(
    (await prisma.variant.findMany({ select: { id: true, legacyId: true } })).map((v) => [v.legacyId, v.id]),
  );
  const locationList = await prisma.location.findMany();
  const locations = new Map(locationList.map((l) => [l.name, l.id]));
  const marker = await readMarker();
  let written = 0;
  let skipped = 0;

  for (let start = since; start <= until; start = addDays(start, 7)) {
    const end = new Date(Math.min(addDays(start, 6).getTime(), until.getTime()));
    await onProgress?.(start.toLocaleDateString("en-US", { month: "short", year: "numeric", timeZone: "UTC" }));
    const rows = await fetchWindow(admin, start, end, locationList.map((l) => l.name));
    if (!rows.length) {
      const existing = await prisma.inventoryMovementDaily.count({ where: { date: { gte: start, lte: end } } });
      assertMovementsCameBack({ rows: rows.length, existing, backfill, since: ymd(start), until: ymd(end) });
    }

    const merged = new Map<string, { variantId: string; locationId: string; date: Date; kind: Kind; qty: number }>();
    for (const r of rows) {
      const mv = classify(String(r.inventory_change_reason), String(r.inventory_state), Number(r.inventory_adjustment_change));
      const variantId = variants.get(String(r.product_variant_id));
      const locationId = locations.get(String(r.inventory_location_name));
      if (!mv || !variantId || !locationId) { skipped++; continue; }
      const date = parseDay(String(r.day));
      const key = `${variantId}|${locationId}|${date.toISOString()}|${mv.kind}`;
      const prev = merged.get(key);
      if (prev) prev.qty += mv.qty;
      else merged.set(key, { variantId, locationId, date, kind: mv.kind, qty: mv.qty });
    }

    await prisma.$transaction([
      prisma.inventoryMovementDaily.deleteMany({ where: { date: { gte: start, lte: end } } }),
      prisma.inventoryMovementDaily.createMany({ data: [...merged.values()] }),
    ]);
    written += merged.size;
    if (!marker.through || ymd(end) > marker.through) {
      marker.through = ymd(end);
      marker.version = MOVEMENTS_VERSION;
      await writeMarker(marker);
    }
  }
  return { movements: written, movementRowsSkipped: skipped };
}

/**
 * Decides the window: a full backfill the first time (or after the stored reasons change),
 * resuming from the last finished week if a backfill was interrupted; otherwise the last 7 days.
 */
export async function movementWindow(today = new Date()) {
  const until = parseDay(ymd(today));
  const marker = await readMarker();
  if (marker.version !== MOVEMENTS_VERSION) {
    await writeMarker({ version: MOVEMENTS_VERSION, through: null }); // start over with the new reasons
    return { since: parseDay(HISTORY_START), until, backfill: true };
  }
  if (!marker.through) return { since: parseDay(HISTORY_START), until, backfill: true };
  const resumeFrom = addDays(parseDay(marker.through), 1);
  const lastWeek = addDays(until, -7);
  return { since: resumeFrom < lastWeek ? resumeFrom : lastWeek, until, backfill: resumeFrom < lastWeek };
}
