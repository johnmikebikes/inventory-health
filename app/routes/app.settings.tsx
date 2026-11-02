import { useEffect, useRef } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { getMarkdownSettings, getSettings, saveMarkdownSettings, saveSettings, type HealthSettings } from "../lib/settings.server";
import type { MarkdownSettings, Rounding } from "../lib/markdown";
import { computeMetrics } from "../lib/metrics.server";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  await authenticate.admin(request);
  const [settings, md, locations] = await Promise.all([
    getSettings(),
    getMarkdownSettings(),
    prisma.location.findMany({ where: { isActive: true }, orderBy: { name: "asc" } }),
  ]);
  return { settings, md, locations: locations.map((l) => ({ id: l.id, name: l.name, sellable: l.countsAsSellable })) };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  await authenticate.admin(request);
  const form = await request.formData();
  const n = (k: string, min: number, max: number, fallback: number) => {
    const v = Number(form.get(k));
    return Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
  };
  const current = await getSettings();
  const locations = await prisma.location.findMany();
  const sellableIds = new Set(String(form.get("sellable") ?? "").split(",").filter(Boolean));
  const patch: Partial<HealthSettings> = {
    deadStockDays: n("deadStockDays", 14, 365, current.deadStockDays),
    deadStockMinAgeDays: n("deadStockMinAgeDays", 0, 365, current.deadStockMinAgeDays),
    lowStockWeeks: n("lowStockWeeks", 0.5, 26, current.lowStockWeeks),
    stockoutMinSold28: n("stockoutMinSold28", 1, 100, current.stockoutMinSold28),
    brokenRunThreshold: n("brokenRunThreshold", 10, 100, current.brokenRunThreshold * 100) / 100,
    brokenRunMinSizes: n("brokenRunMinSizes", 2, 20, current.brokenRunMinSizes),
    preReleaseMaxDays: n("preReleaseMaxDays", 14, 730, current.preReleaseMaxDays),
    excludeTag: String(form.get("excludeTag") ?? current.excludeTag).trim() || current.excludeTag,
    nonSellableLocationNames: locations.filter((l) => !sellableIds.has(l.id)).map((l) => l.name),
  };
  const saved = await saveSettings(patch);

  // Markdown rules
  const md = await getMarkdownSettings();
  const list = (k: string) => String(form.get(k) ?? "").split(",").map((x) => x.trim()).filter(Boolean);
  const rounding = String(form.get("md.rounding") ?? md.rounding);
  const mdPatch: Partial<MarkdownSettings> = {
    tierPercents: [n("md.t1", 5, 80, md.tierPercents[0]), n("md.t2", 5, 80, md.tierPercents[1]), n("md.t3", 5, 85, md.tierPercents[2])],
    minAgeDays: n("md.minAgeDays", 7, 720, md.minAgeDays),
    t2AgeDays: n("md.t2AgeDays", 14, 720, md.t2AgeDays),
    t3AgeDays: n("md.t3AgeDays", 30, 1000, md.t3AgeDays),
    maxSellThrough: n("md.maxSellThrough", 1, 100, md.maxSellThrough * 100) / 100,
    holdWeeksOfSupply: n("md.holdWeeksOfSupply", 0, 52, md.holdWeeksOfSupply),
    recentReceiptDays: n("md.recentReceiptDays", 0, 120, md.recentReceiptDays),
    cooldownDays: n("md.cooldownDays", 1, 120, md.cooldownDays),
    marginFloorPct: n("md.marginFloorPct", -50, 90, md.marginFloorPct),
    rounding: (["99", "00", "none"].includes(rounding) ? rounding : md.rounding) as Rounding,
    limitedTag: String(form.get("md.limitedTag") ?? md.limitedTag).trim(),
    saleTag: String(form.get("md.saleTag") ?? md.saleTag).trim(),
    excludedTags: list("md.excludedTags"),
    excludedVendors: list("md.excludedVendors"),
  };
  await saveMarkdownSettings(mdPatch);
  for (const l of locations) {
    await prisma.location.update({ where: { id: l.id }, data: { countsAsSellable: sellableIds.has(l.id) } });
  }
  // Recalculate with the new rules (no Shopify calls needed).
  computeMetrics(new Date(), saved).catch((e) => console.error("Recompute failed", e));
  return { ok: true };
};

const FIELDS: { key: keyof HealthSettings; label: string; help: string; suffix?: string; step?: number }[] = [
  { key: "deadStockDays", label: "Dead stock: no sales in", suffix: "days", help: "A style is dead stock when it hasn't sold in this many days…" },
  { key: "deadStockMinAgeDays", label: "…and is older than", suffix: "days", help: "…so brand-new arrivals aren't flagged." },
  { key: "lowStockWeeks", label: "Low stock: under", suffix: "weeks of supply", step: 0.5, help: "Based on the last 28 days of sales." },
  { key: "stockoutMinSold28", label: "Stockout: sold at least", suffix: "in 28 days", help: "Out-of-stock sizes only count if they were still selling." },
  { key: "brokenRunThreshold", label: "Broken run: under", suffix: "% of sizes in stock", help: "Share of a style's sizes that must be in stock." },
  { key: "brokenRunMinSizes", label: "Only judge runs with at least", suffix: "sizes", help: "Skips one-size items like hats and socks." },
  { key: "preReleaseMaxDays", label: "Pre-release lasts up to", suffix: "days", help: "Unpublished stock that has never sold counts as pre-release (not aging) for this long after it's created. Drafts are always pre-release until they sell." },
];

export default function Settings() {
  const { settings, md, locations } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const shopify = useAppBridge();
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (fetcher.state === "idle" && fetcher.data?.ok) shopify.toast.show("Saved. Recalculating…");
  }, [fetcher.state, fetcher.data, shopify]);

  const save = () => {
    const root = box.current;
    if (!root) return;
    const data: Record<string, string> = {};
    root.querySelectorAll<HTMLElement & { value: string }>("[data-setting]").forEach((el) => {
      data[el.dataset.setting!] = String(el.value);
    });
    const sellable: string[] = [];
    root.querySelectorAll<HTMLElement & { checked: boolean }>("[data-location]").forEach((el) => {
      if (el.checked) sellable.push(el.dataset.location!);
    });
    data.sellable = sellable.join(",");
    fetcher.submit(data, { method: "POST" });
  };

  const valueOf = (k: keyof HealthSettings) =>
    k === "brokenRunThreshold" ? String(Math.round(settings.brokenRunThreshold * 100)) : String(settings[k]);

  return (
    <s-page heading="Settings">
      <div ref={box}>
        <s-section heading="Thresholds">
          <s-stack direction="block" gap="base">
            {FIELDS.map((f) => (
              <s-number-field
                key={f.key}
                data-setting={f.key}
                label={f.label}
                suffix={f.suffix}
                details={f.help}
                step={f.step ?? 1}
                defaultValue={valueOf(f.key)}
              />
            ))}
            <s-text-field data-setting="excludeTag" label="Hide products tagged" details="Use for display pairs, consignment, and anything that shouldn't count." defaultValue={settings.excludeTag} />
          </s-stack>
        </s-section>
        <s-section heading="Markdown rules">
          <s-stack direction="block" gap="base">
            <s-text color="subdued">How styles earn a markdown step. Changes apply to the Markdowns screen right away.</s-text>
            <s-grid gridTemplateColumns="repeat(3, minmax(0, 1fr))" gap="base">
              <s-number-field data-setting="md.t1" label="Step 1" suffix="% off" defaultValue={String(md.tierPercents[0])} />
              <s-number-field data-setting="md.t2" label="Step 2" suffix="% off" defaultValue={String(md.tierPercents[1])} />
              <s-number-field data-setting="md.t3" label="Step 3" suffix="% off" defaultValue={String(md.tierPercents[2])} />
              <s-number-field data-setting="md.minAgeDays" label="Step 1 when avg age is at least" suffix="days" defaultValue={String(md.minAgeDays)} details="…and sell-through is below the limit below" />
              <s-number-field data-setting="md.t2AgeDays" label="Step 2 when avg age is at least" suffix="days" defaultValue={String(md.t2AgeDays)} />
              <s-number-field data-setting="md.t3AgeDays" label="Step 3 for dead stock older than" suffix="days" defaultValue={String(md.t3AgeDays)} />
              <s-number-field data-setting="md.maxSellThrough" label="Step 1 only if 90-day sell-through under" suffix="%" defaultValue={String(Math.round(md.maxSellThrough * 100))} />
              <s-number-field data-setting="md.holdWeeksOfSupply" label="Hold if weeks of supply under" suffix="weeks" defaultValue={String(md.holdWeeksOfSupply)} details="Selling fine; unless it's dead stock" />
              <s-number-field data-setting="md.recentReceiptDays" label="Hold if mostly received within" suffix="days" defaultValue={String(md.recentReceiptDays)} />
              <s-number-field data-setting="md.cooldownDays" label="Wait between steps" suffix="days" defaultValue={String(md.cooldownDays)} />
              <s-number-field data-setting="md.marginFloorPct" label="Never below this margin" suffix="% of new price" defaultValue={String(md.marginFloorPct)} details="Use 0 to allow selling at cost" />
            </s-grid>
            <s-grid gridTemplateColumns="repeat(2, minmax(0, 1fr))" gap="base">
              <s-text-field data-setting="md.rounding" label="Price endings (99, 00 or none)" defaultValue={md.rounding} />
              <s-text-field data-setting="md.saleTag" label="Tag marked-down products" defaultValue={md.saleTag} details="Use it for an automated Sale collection. Leave blank to skip." />
              <s-text-field data-setting="md.limitedTag" label="Never suggest products tagged" defaultValue={md.limitedTag} details="For hyped or limited releases" />
              <s-text-field data-setting="md.excludedTags" label="Also exclude these tags (comma separated)" defaultValue={md.excludedTags.join(", ")} />
              <s-text-field data-setting="md.excludedVendors" label="Exclude these brands (comma separated)" defaultValue={md.excludedVendors.join(", ")} details="For brands with pricing rules (MAP)" />
            </s-grid>
            <s-text color="subdued">Always-in-stock styles (the Stockouts watchlist) are never suggested.</s-text>
          </s-stack>
        </s-section>
        <s-section heading="Locations that count as sellable">
          <s-stack direction="block" gap="small-200">
            <s-text color="subdued">Unchecked locations still have their own view, but stay out of the “All sellable locations” totals.</s-text>
            {locations.map((l) => (
              <s-checkbox key={l.id} data-location={l.id} label={l.name} defaultChecked={l.sellable} />
            ))}
          </s-stack>
        </s-section>
        <s-section>
          <s-button variant="primary" onClick={save} {...(fetcher.state !== "idle" ? { loading: true } : {})}>
            Save settings
          </s-button>
        </s-section>
      </div>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
