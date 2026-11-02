import { useEffect, useRef, useState } from "react";
import type { ActionFunctionArgs, HeadersFunction, LoaderFunctionArgs } from "react-router";
import { useFetcher, useLoaderData, useRevalidator } from "react-router";
import { boundary } from "@shopify/shopify-app-react-router/server";
import { authenticate } from "../shopify.server";
import prisma from "../db.server";
import { adminForShop } from "../lib/admin.server";
import { applyBatch, applyEnabled, isBatchRunning, releaseStuckBatches, repriceDraft, revertBatch } from "../lib/markdown.server";
import { adminProductUrl, money, num } from "../lib/format";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  if (applyEnabled()) await releaseStuckBatches(adminForShop(session.shop));
  const batch = await prisma.markdownBatch.findUnique({ where: { id: params.id }, include: { lines: { orderBy: [{ title: "asc" }, { variantTitle: "asc" }] } } });
  if (!batch) throw new Response("Not found", { status: 404 });
  const ids = [...new Set(batch.lines.map((l) => l.productId))];
  const styles = await prisma.styleRow.findMany({ where: { productId: { in: ids }, locationId: "ALL" }, select: { productId: true, onHand: true } });
  const onHandBy = new Map(styles.map((s) => [s.productId, s.onHand]));

  // One summary row per style
  const byProduct = new Map<string, any>();
  for (const l of batch.lines) {
    const p = byProduct.get(l.productId) ?? {
      productId: l.productId, title: l.title, tier: l.tier, sizes: 0, onHand: onHandBy.get(l.productId) ?? 0,
      oldMin: Infinity, oldMax: 0, newMin: Infinity, newMax: 0, compare: 0, minMargin: null as number | null,
      statuses: {} as Record<string, number>, messages: new Set<string>(),
    };
    p.sizes++;
    p.oldMin = Math.min(p.oldMin, l.oldPriceCents); p.oldMax = Math.max(p.oldMax, l.oldPriceCents);
    p.newMin = Math.min(p.newMin, l.newPriceCents); p.newMax = Math.max(p.newMax, l.newPriceCents);
    p.compare = Math.max(p.compare, l.newCompareCents ?? 0);
    if (l.costCents && l.newPriceCents) {
      const m = (l.newPriceCents - l.costCents) / l.newPriceCents;
      p.minMargin = p.minMargin === null ? m : Math.min(p.minMargin, m);
    }
    p.statuses[l.status] = (p.statuses[l.status] ?? 0) + 1;
    if (l.message) p.messages.add(l.message);
    byProduct.set(l.productId, p);
  }
  const products = [...byProduct.values()].map((p) => ({ ...p, messages: [...p.messages] }));
  const pending = batch.lines.filter((l) => l.status === "pending");
  return {
    batch: {
      id: batch.id, status: batch.status, percent: batch.percent, rounding: batch.rounding,
      createdAt: batch.createdAt.toISOString(), appliedAt: batch.appliedAt?.toISOString() ?? null,
      revertedAt: batch.revertedAt?.toISOString() ?? null, error: batch.error, stats: batch.stats ? JSON.parse(batch.stats) : null,
    },
    products,
    totals: {
      sizes: batch.lines.length,
      pending: pending.length,
      styles: products.length,
      // Retail value at the old vs new prices for units on hand (approximate: style units × avg price change)
      markdownCents: products.reduce((a, p) => a + p.onHand * Math.max(0, (p.oldMin + p.oldMax) / 2 - (p.newMin + p.newMax) / 2), 0),
    },
    running: isBatchRunning(),
    applyEnabled: applyEnabled(),
    lines: batch.lines.map((l) => ({
      title: l.title, size: l.variantTitle, status: l.status, tier: l.tier,
      cost: l.costCents, oldPrice: l.oldPriceCents, oldCompare: l.oldCompareCents,
      newPrice: l.newPriceCents, newCompare: l.newCompareCents, message: l.message,
    })),
  };
};

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session, sessionToken, redirect } = await authenticate.admin(request);
  const id = params.id!;
  const form = await request.formData();
  const intent = String(form.get("intent"));
  const userId = sessionToken?.sub ? String(sessionToken.sub) : null;
  if (intent === "reprice") {
    await repriceDraft(id, Number(form.get("percent") ?? 0) || 0);
    return { ok: true };
  }
  if (intent === "remove") {
    await prisma.markdownLine.deleteMany({ where: { batchId: id, productId: String(form.get("productId")), batch: { status: "draft" } } });
    return { ok: true };
  }
  if (intent === "delete") {
    await prisma.markdownBatch.deleteMany({ where: { id, status: "draft" } });
    return redirect("/app/markdowns?tab=batches");
  }
  if ((intent === "apply" || intent === "revert") && !applyEnabled()) {
    return { ok: false, error: "Price changes are turned off for now." };
  }
  if (intent === "apply" || intent === "revert") {
    const admin = adminForShop(session.shop);
    const job = intent === "apply" ? applyBatch(admin, id, userId) : revertBatch(admin, id);
    // Errors that mean "not now" (a double click, a second tab) are shown, not saved on the batch.
    const notNow = (m: string) => /Another markdown batch|Only a draft|Only an applied/.test(m);
    const early = await Promise.race([job.then(() => null, (e) => e), new Promise((r) => setTimeout(r, 300, null))]);
    if (early instanceof Error && notNow(early.message)) return { ok: false, error: early.message };
    job.catch(async (e) => {
      console.error(`Markdown ${intent} failed`, e);
      if (notNow(String(e?.message))) return;
      await prisma.markdownBatch.update({ where: { id }, data: { error: String(e?.message ?? e) } }).catch(() => null);
    });
    return { ok: true };
  }
  return { ok: false };
};

const STATUS_LABEL: Record<string, string> = {
  draft: "Draft, not applied", applying: "Applying…", applied: "Applied", partial: "Partly applied", failed: "Failed", reverting: "Reverting…", reverted: "Reverted",
};
const range = (a: number, b: number) => (a === b ? money(a) : `${money(a)}–${money(b)}`);

export default function Batch() {
  const { batch, products, totals, running, applyEnabled, lines } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const revalidator = useRevalidator();
  const [confirming, setConfirming] = useState<"apply" | "revert" | null>(null);
  const pctRef = useRef<HTMLSelectElement>(null);
  const busy = batch.status === "applying" || batch.status === "reverting" || running;

  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => revalidator.revalidate(), 4000);
    return () => clearInterval(t);
  }, [busy, revalidator]);

  const submit = (data: Record<string, string>) => fetcher.submit(data, { method: "POST" });
  const isDraft = batch.status === "draft";
  const canRevert = applyEnabled && (batch.status === "applied" || batch.status === "partial");

  const exportCsv = () => {
    const d = (c: number | null) => (c === null || c === undefined ? "" : (c / 100).toFixed(2));
    const esc = (v: string) => (/[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const header = ["Style", "Size", "Step", "Cost", "Current price", "Current compare-at", "New price", "New compare-at", "Margin at new price", "Status", "Note"];
    const rows = lines.map((l) => [
      l.title, l.size, l.tier ? String(l.tier) : "", d(l.cost), d(l.oldPrice), d(l.oldCompare), d(l.newPrice), d(l.newCompare),
      l.cost && l.newPrice ? `${Math.round(((l.newPrice - l.cost) / l.newPrice) * 100)}%` : "", l.status, l.message ?? "",
    ].map(esc).join(","));
    const blob = new Blob([[header.join(","), ...rows].join("\n")], { type: "text/csv" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `markdown-draft-${batch.createdAt.slice(0, 10)}.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  return (
    <s-page heading="Markdown batch" inlineSize="large">
      <s-link slot="breadcrumb-actions" href="/app/markdowns?tab=batches">Markdowns</s-link>

      <s-section>
        <s-stack direction="block" gap="base">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-badge tone={batch.status === "applied" ? "success" : batch.status === "failed" ? "critical" : isDraft ? "info" : "warning"}>
              {STATUS_LABEL[batch.status] ?? batch.status}
            </s-badge>
            <s-text color="subdued">
              {`${num(totals.styles)} styles · ${num(totals.sizes)} sizes · ${batch.percent > 0 ? `${batch.percent}% off` : "each style's suggested step"} · prices end in .${batch.rounding === "none" ? "xx" : batch.rounding}`}
            </s-text>
          </s-stack>

          {!applyEnabled ? (
            <s-banner tone="info" heading="Price changes are turned off">
              This is a preview. Build and adjust drafts, then export the CSV to review with the team. Nothing here changes prices in Shopify.
            </s-banner>
          ) : null}
          {batch.error ? <s-banner tone="critical">{batch.error}</s-banner> : null}
          {fetcher.data && "error" in fetcher.data && fetcher.data.error ? <s-banner tone="warning">{fetcher.data.error}</s-banner> : null}
          {batch.stats ? (
            <s-text>
              {Object.entries(batch.stats as Record<string, number>).map(([k, v]) => `${v} ${k}`).join(" · ")}
            </s-text>
          ) : null}

          {isDraft ? (
            <s-stack direction="inline" gap="small-200" alignItems="center">
              <select ref={pctRef} defaultValue={String(batch.percent)} aria-label="Markdown" style={{ padding: "6px 8px", borderRadius: 8, border: "1px solid #8a8a8a" }}>
                <option value="0">Each style's suggested step</option>
                {[10, 15, 20, 25, 30, 35, 40, 50, 60].map((p) => <option key={p} value={p}>{`${p}% off all`}</option>)}
              </select>
              <s-button onClick={() => submit({ intent: "reprice", percent: pctRef.current?.value ?? "0" })}>Recalculate</s-button>
              {applyEnabled ? (
                <s-button variant="primary" onClick={() => setConfirming("apply")} {...(totals.pending ? {} : { disabled: true })}>
                  {`Apply ${num(totals.pending)} price changes`}
                </s-button>
              ) : null}
              <s-button icon="export" onClick={exportCsv}>Export CSV</s-button>
              <s-button variant="tertiary" tone="critical" onClick={() => submit({ intent: "delete" })}>Discard draft</s-button>
            </s-stack>
          ) : null}

          {canRevert ? (
            <s-stack direction="inline" gap="small-200">
              <s-button tone="critical" onClick={() => setConfirming("revert")}>Revert this batch</s-button>
            </s-stack>
          ) : null}

          {confirming ? (
            <s-banner tone="warning" heading={confirming === "apply" ? "Change these prices in Shopify?" : "Put these prices back?"}>
              <s-stack direction="block" gap="small-200">
                <s-text>
                  {confirming === "apply"
                    ? `This sets new prices on ${num(totals.pending)} sizes across ${num(totals.styles)} styles, online and in every store, right away. The current price becomes the compare-at (strikethrough) price unless the item is already on sale. You can revert the batch later.`
                    : "This restores the old price and compare-at on every size from this batch whose price hasn't been changed since. Anything changed since is left alone."}
                </s-text>
                <s-stack direction="inline" gap="small-200">
                  <s-button variant="primary" onClick={() => { submit({ intent: confirming }); setConfirming(null); }}>
                    {confirming === "apply" ? "Yes, apply" : "Yes, revert"}
                  </s-button>
                  <s-button variant="tertiary" onClick={() => setConfirming(null)}>Cancel</s-button>
                </s-stack>
              </s-stack>
            </s-banner>
          ) : null}

          {busy ? <s-banner tone="info">Working… this page updates itself every few seconds. You can leave it open or come back later.</s-banner> : null}
        </s-stack>
      </s-section>

      <s-section>
        <s-table>
          <s-table-header-row>
            <s-table-header listSlot="primary">Style</s-table-header>
            <s-table-header format="numeric">On hand</s-table-header>
            <s-table-header format="numeric">Now</s-table-header>
            <s-table-header format="numeric">New price</s-table-header>
            <s-table-header format="numeric">Compare-at</s-table-header>
            <s-table-header format="numeric">Margin</s-table-header>
            <s-table-header>Status</s-table-header>
            {isDraft ? <s-table-header /> : null}
          </s-table-header-row>
          <s-table-body>
            {products.map((p) => (
              <s-table-row key={p.productId}>
                <s-table-cell>
                  <s-stack direction="block" gap="small-300">
                    <s-link href={adminProductUrl(p.productId)} target="_blank">{p.title}</s-link>
                    <s-text color="subdued">{`${p.sizes} sizes${p.tier ? ` · step ${p.tier}` : ""}`}</s-text>
                  </s-stack>
                </s-table-cell>
                <s-table-cell>{num(p.onHand)}</s-table-cell>
                <s-table-cell>{range(p.oldMin, p.oldMax)}</s-table-cell>
                <s-table-cell>{range(p.newMin, p.newMax)}</s-table-cell>
                <s-table-cell>{p.compare ? money(p.compare) : "—"}</s-table-cell>
                <s-table-cell>{p.minMargin === null ? "—" : `${Math.round(p.minMargin * 100)}%`}</s-table-cell>
                <s-table-cell>
                  <s-stack direction="block" gap="small-300">
                    <s-text>{Object.entries(p.statuses as Record<string, number>).map(([k, v]) => `${v} ${k.replace("_", " ")}`).join(", ")}</s-text>
                    {p.messages.length ? <s-text color="subdued">{p.messages.join("; ")}</s-text> : null}
                  </s-stack>
                </s-table-cell>
                {isDraft ? (
                  <s-table-cell>
                    <s-button variant="tertiary" onClick={() => submit({ intent: "remove", productId: p.productId })}>Remove</s-button>
                  </s-table-cell>
                ) : null}
              </s-table-row>
            ))}
          </s-table-body>
        </s-table>
      </s-section>
    </s-page>
  );
}

export const headers: HeadersFunction = (headersArgs) => boundary.headers(headersArgs);
