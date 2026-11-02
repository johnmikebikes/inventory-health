import { useMemo, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { resolveContext } from "../lib/filters.server";
import { applyEnabled, createDraftBatch, getSuggestions, releaseStuckBatches } from "../lib/markdown.server";
import { FilterBar, useFilterQuery } from "../components/FilterBar";
import { adminProductUrl, money, num } from "../lib/format";

type Tab = "suggest" | "hold" | "clearance" | "batches";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { sessionToken } = await authenticate.admin(request);
  const ctx = await resolveContext(request, sessionToken);
  const tab = ((new URL(request.url).searchParams.get("tab") as Tab) || "suggest") as Tab;
  await releaseStuckBatches();
  const [{ settings, suggestions }, batches] = await Promise.all([
    getSuggestions(ctx.filters),
    prisma.markdownBatch.findMany({ orderBy: { createdAt: "desc" }, take: 50, include: { _count: { select: { lines: true } } } }),
  ]);
  const pick = (st: string) => suggestions.filter((x) => x.status === st);
  const slim = (xs: typeof suggestions) =>
    xs.map((x) => ({
      id: x.productId, title: x.row.title, vendor: x.row.vendor, tier: x.tier, percent: x.percent,
      reasons: x.reasons, blockers: x.blockers, stakeCents: x.stakeCents, costCents: x.row.costCents,
      onHand: x.row.onHand, avgPriceCents: x.row.avgPriceCents, ageDays: x.row.ageDays,
    }));
  const groups = { suggest: pick("suggest"), hold: pick("hold"), clearance: pick("clearance") };
  return {
    ctx, tab,
    applyEnabled: applyEnabled(),
    tierPercents: settings.tierPercents,
    counts: { suggest: groups.suggest.length, hold: groups.hold.length, clearance: groups.clearance.length, batches: batches.length },
    stake: { suggest: groups.suggest.reduce((a, x) => a + x.stakeCents, 0), clearance: groups.clearance.reduce((a, x) => a + x.stakeCents, 0) },
    rows: tab === "batches" ? [] : slim(groups[tab]),
    batches: batches.map((b) => ({
      id: b.id, status: b.status, percent: b.percent, createdAt: b.createdAt.toISOString(),
      appliedAt: b.appliedAt?.toISOString() ?? null, lines: b._count.lines, stats: b.stats,
    })),
  };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { sessionToken, redirect } = await authenticate.admin(request);
  const ctx = await resolveContext(request, sessionToken);
  const form = await request.formData();
  const productIds = String(form.get("productIds") ?? "").split(",").filter(Boolean);
  if (!productIds.length) return { error: "Pick at least one style." };
  const id = await createDraftBatch({
    productIds,
    percent: Number(form.get("percent") ?? 0) || 0,
    createdBy: ctx.userId,
    filters: ctx.filters,
  });
  return redirect(`/app/markdowns/${id}`);
};

const TIER_TONE: Record<number, "info" | "warning" | "critical"> = { 1: "info", 2: "warning", 3: "critical" };
const STATUS_LABEL: Record<string, string> = {
  draft: "Draft", applying: "Applying…", applied: "Applied", partial: "Partly applied", failed: "Failed", reverting: "Reverting…", reverted: "Reverted",
};
const PAGE = 50;

export default function Markdowns() {
  const { ctx, tab, rows, counts, stake, batches, tierPercents, applyEnabled } = useLoaderData<typeof loader>();
  const link = useFilterQuery();
  const fetcher = useFetcher<typeof action>();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);
  const pctRef = useRef<HTMLSelectElement>(null);
  const shown = useMemo(() => rows.slice(page * PAGE, page * PAGE + PAGE), [rows, page]);
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  const allOnPage = shown.length > 0 && shown.every((r) => selected.has(r.id));
  const selectable = tab !== "batches";

  const create = () =>
    fetcher.submit(
      { productIds: [...selected].join(","), percent: pctRef.current?.value ?? "0" },
      { method: "POST" },
    );

  const tabs: { key: Tab; label: string }[] = [
    { key: "suggest", label: `Suggested (${num(counts.suggest)})` },
    { key: "clearance", label: `Clearance (${num(counts.clearance)})` },
    { key: "hold", label: `Held (${num(counts.hold)})` },
    { key: "batches", label: `Batches (${num(counts.batches)})` },
  ];

  return (
    <s-page heading="Markdowns" inlineSize="large">
      <FilterBar ctx={ctx} />
      <s-section>
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="small-200">
            {tabs.map((t) => (
              <s-button key={t.key} variant={t.key === tab ? "secondary" : "tertiary"} href={link("/app/markdowns", { tab: t.key })}>
                {t.label}
              </s-button>
            ))}
          </s-stack>
          <s-text color="subdued">
            {tab === "suggest"
              ? `Styles that have earned a markdown step, biggest aged dollars first. ${money(stake.suggest)} of aged stock at cost. ${applyEnabled ? "Prices change everywhere (online and all stores), only after you review a batch and click Apply." : "Price changes are turned off: batches are previews you can review and export."}`
              : tab === "clearance"
                ? `Already at step 3 for a full cooldown and still not moving: ${money(stake.clearance)} at cost. Think clearance channels, bundles or an RTV rather than another markdown.`
                : tab === "hold"
                  ? "Styles in stock that aren't suggested, and why. You can still add any of them to a batch by hand."
                  : "Every markdown batch, newest first. Open one to see each price change or revert it."}
          </s-text>

          {fetcher.data && "error" in fetcher.data ? <s-banner tone="critical">{fetcher.data.error}</s-banner> : null}

          {tab === "batches" ? (
            batches.length === 0 ? (
              <s-text color="subdued">No batches yet.</s-text>
            ) : (
              <s-table>
                <s-table-header-row>
                  <s-table-header listSlot="primary">Batch</s-table-header>
                  <s-table-header>Status</s-table-header>
                  <s-table-header>Markdown</s-table-header>
                  <s-table-header format="numeric">Sizes</s-table-header>
                  <s-table-header>Applied</s-table-header>
                </s-table-header-row>
                <s-table-body>
                  {batches.map((b) => (
                    <s-table-row key={b.id}>
                      <s-table-cell><s-link href={`/app/markdowns/${b.id}`}>{new Date(b.createdAt).toLocaleString()}</s-link></s-table-cell>
                      <s-table-cell><s-badge tone={b.status === "applied" ? "success" : b.status === "failed" ? "critical" : b.status === "draft" ? "info" : "warning"}>{STATUS_LABEL[b.status] ?? b.status}</s-badge></s-table-cell>
                      <s-table-cell>{b.percent > 0 ? `${b.percent}% off` : "Suggested steps"}</s-table-cell>
                      <s-table-cell>{num(b.lines)}</s-table-cell>
                      <s-table-cell>{b.appliedAt ? new Date(b.appliedAt).toLocaleString() : "—"}</s-table-cell>
                    </s-table-row>
                  ))}
                </s-table-body>
              </s-table>
            )
          ) : (
            <>
              <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
                <s-text color="subdued">{`${num(rows.length)} styles${selected.size ? ` · ${selected.size} selected` : ""}`}</s-text>
                <s-stack direction="inline" gap="small-200" alignItems="center">
                  <select ref={pctRef} defaultValue="0" aria-label="Markdown" style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid #8a8a8a" }}>
                    <option value="0">{`Suggested step (${tierPercents.join(" / ")}%)`}</option>
                    {[10, 15, 20, 25, 30, 35, 40, 50, 60].map((p) => (
                      <option key={p} value={p}>{`${p}% off all selected`}</option>
                    ))}
                  </select>
                  <s-button variant="primary" icon="discount" onClick={create} {...(selected.size ? {} : { disabled: true })} {...(fetcher.state !== "idle" ? { loading: true } : {})}>
                    {selected.size ? `Preview markdown for ${selected.size}` : "Select styles to preview a markdown"}
                  </s-button>
                </s-stack>
              </s-stack>

              {rows.length === 0 ? (
                <s-box padding="large-200"><s-text color="subdued">Nothing here for these filters.</s-text></s-box>
              ) : (
                <s-table>
                  <s-table-header-row>
                    {selectable ? (
                      <s-table-header>
                        <input
                          type="checkbox"
                          aria-label="Select page"
                          checked={allOnPage}
                          onChange={() => {
                            const next = new Set(selected);
                            shown.forEach((r) => (allOnPage ? next.delete(r.id) : next.add(r.id)));
                            setSelected(next);
                          }}
                        />
                      </s-table-header>
                    ) : null}
                    <s-table-header listSlot="primary">Style</s-table-header>
                    <s-table-header>{tab === "hold" ? "Held because" : "Why"}</s-table-header>
                    <s-table-header format="numeric">Aged (cost)</s-table-header>
                    <s-table-header format="numeric">On hand</s-table-header>
                    <s-table-header format="numeric">Avg price</s-table-header>
                  </s-table-header-row>
                  <s-table-body>
                    {shown.map((r) => (
                      <s-table-row key={r.id}>
                        <s-table-cell>
                          <input
                            type="checkbox"
                            aria-label={`Select ${r.title}`}
                            checked={selected.has(r.id)}
                            onChange={() => {
                              const next = new Set(selected);
                              next.has(r.id) ? next.delete(r.id) : next.add(r.id);
                              setSelected(next);
                            }}
                          />
                        </s-table-cell>
                        <s-table-cell>
                          <s-stack direction="block" gap="small-300">
                            <s-link href={adminProductUrl(r.id)} target="_blank">{r.title}</s-link>
                            <s-text color="subdued">{r.vendor}</s-text>
                            {r.tier > 0 ? <s-badge tone={TIER_TONE[r.tier]}>{`Step ${r.tier} · ${r.percent}% off`}</s-badge> : null}
                          </s-stack>
                        </s-table-cell>
                        <s-table-cell>
                          <s-stack direction="block" gap="small-300">
                            {tab === "hold" ? <s-text>{r.blockers.join(" · ")}</s-text> : null}
                            <s-text color="subdued">{r.reasons.join(" · ")}</s-text>
                          </s-stack>
                        </s-table-cell>
                        <s-table-cell>{money(r.stakeCents)}</s-table-cell>
                        <s-table-cell>{num(r.onHand)}</s-table-cell>
                        <s-table-cell>{money(r.avgPriceCents)}</s-table-cell>
                      </s-table-row>
                    ))}
                  </s-table-body>
                </s-table>
              )}

              {pages > 1 ? (
                <s-stack direction="inline" gap="base" alignItems="center" justifyContent="center">
                  <s-button variant="tertiary" onClick={() => setPage(Math.max(0, page - 1))} {...(page === 0 ? { disabled: true } : {})}>Previous</s-button>
                  <s-text color="subdued">{`Page ${page + 1} of ${pages}`}</s-text>
                  <s-button variant="tertiary" onClick={() => setPage(Math.min(pages - 1, page + 1))} {...(page >= pages - 1 ? { disabled: true } : {})}>Next</s-button>
                </s-stack>
              ) : null}
            </>
          )}
        </s-stack>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
