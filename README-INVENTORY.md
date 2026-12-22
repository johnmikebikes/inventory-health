# Inventory Health (CORPORATE)

A read-only inventory health dashboard, embedded in the Shopify admin.
Spec: [Inventory Health Dashboard: Module 1 Spec](https://claude.ai/artifact/HwoQo2D485BnEwHL1VeeAr)

## Screens

| Screen | What it answers |
| --- | --- |
| Overview | Value at cost and retail, sell-through, aged %, dead stock, stockouts, broken runs, value by age, top brands. Every tile, bar and brand links to the styles behind it. |
| Aging & dead stock | Aged 90+ / dead / everything in stock, with checkboxes ready for Module 2 markdowns. |
| Size runs | Broken runs with a size grid per style (filled = in stock, outlined = sold out). |
| Stockouts | The "Always in stock" watchlist (search to add) plus out-of-stock and low-stock sizes. |
| All styles | Every style with sorting and CSV export; also where drill-downs land. |
| Markdowns | Suggested markdown steps (with reasons), Held (with why), Clearance, and batch history. Select → review a draft batch → Apply → Revert. |
| Settings | Thresholds, the hide tag, which locations count as sellable, and markdown rules. |

Filters (location, brand, type, archived) and saved views work on every screen. Each Shopify location gets an automatic view.

## How markdowns work (Module 2a)

- **Suggestions** are chain-wide (prices are the same online and in every store). A style earns:
  step 1 (default 20%) at avg age 60+ days with 90-day sell-through under 40% and 12+ weeks of supply;
  step 2 (30%) at avg age 120+; step 3 (40%) for dead stock 150+ days old or a broken run with 3 or fewer pairs left.
  After a markdown, the style waits out a cooldown (21 days) and, if it still qualifies, is offered the next step.
  After step 3 it moves to Clearance instead of a fourth markdown.
- **Never suggested:** pre-release, Always-in-stock watchlist styles, the "limited" tag, excluded tags/brands,
  anything in its cooldown, mostly-new stock, styles selling fine (under 8 weeks of supply), styles missing cost.
- **Prices:** steps are % off the original price (if already on sale, off the compare-at). A batch-wide manual % is off
  the current price. Prices end in .99 by default and never go below the margin floor (15% of the new price).
  Compare-at is always a price we actually charged: the existing compare-at if on sale, otherwise the current price.
- **Applying:** re-reads live prices first and skips any size whose price changed since the preview. Each change is
  logged before it's written; if the server restarts mid-batch, opening the batch reconciles every line with Shopify.
  Marked-down products get the `ih-markdown` tag (for a Sale collection).
- **Revert:** restores old price and compare-at only where the live price is still the one the batch set.
- Needs the `write_products` scope (approve the update in Shopify after deploying).

## How the numbers are made

- **Stock and catalog**: bulk operations each night (products, then variants with inventory levels), plus webhooks in between.
- **Removals**: a sync deletes a product or size only when Shopify confirms it's gone, because that also deletes its
  history. If an export comes back empty or leaves out more than 1% of items that still exist (at least 25), the sync
  fails, deletes nothing and keeps the last calculated numbers. A blank stock export or a blank week of history stops it
  too. The nightly GitHub log shows how many were removed and missed. Rules: `app/lib/sync/removal.ts`.
- **Movements**: ShopifyQL `inventory_adjustment_history` by day, variant and location. Initial adjustments and corrections that add units count as stock in; `order_fulfilled` is sold; `restock` is returned. Transfers between our locations are ignored, so they never reset age. Checked against Shopify: 12,797 fulfilled vs 12,827 net items sold over 90 days.
- **Age (FIFO receipt layers)**: every receipt is its own layer; sales and negative adjustments use up the oldest
  layers first. What's left is the age of the stock on hand. A style shows its units-weighted average age, its oldest
  units, and dollars by age band. Receipts are initial adjustments, corrections, manual adjustments, counts and
  "Received" adjustments that add units (Received = exact; the rest are inferred). Stock older than the 2024 history
  is estimated and shows "~".
- **Pre-release**: never sold and either a draft, or unpublished and created within 180 days. The age clock starts at
  the first sale or the launch publish date, whichever comes first (so selling in POS before the drop starts it).
- **Size runs**: expected sizes = variants with a SKU/UPC or any stock history.

## Local development (dev store)

```
cd ~/Projects/Corporate/workspace/apps/inventory-health
npm run dev
```
`npm test` checks the rules. `npm run test:sync` runs the real sync against a throwaway database and a pretend Shopify.

Uses SQLite (`prisma/dev.sqlite`) and the inventory-health-test dev store. **After the app is live on Render, don't run `npm run dev` against it.** A separate dev app comes later.

## Deploy to Render (free tier)

1. **GitHub**: commit this folder and push it to a private repo named `inventory-health`.
2. **Render**: New > Blueprint, then pick the repo. Render reads `render.yaml` (a free web service plus free Postgres). It asks for:
   - `SHOPIFY_API_KEY`: the `client_id` in `shopify.app.inventory-health.toml`
   - `SHOPIFY_API_SECRET`: Dev Dashboard > Apps > Inventory Health > Settings > Secret
   - `SHOPIFY_APP_URL`: `https://inventory-health.onrender.com` (fix it after the first deploy if Render picks a different address)
3. **Shopify**: `node scripts/set-app-url.mjs https://<your-app>.onrender.com`, then `npm run deploy`. Install from Dev Dashboard > Inventory Health > Installs > Install app > Corporate.
4. **Nightly sync**: in the GitHub repo, go to Settings > Secrets and variables > Actions and add `APP_URL` and `JOB_TOKEN` (copy `JOB_TOKEN` from the Render service's Environment tab).

### Free-tier notes

- The app sleeps after 15 minutes without visits. The first open after that takes about a minute.
- The free Postgres database expires after 30 days. Upgrade it to Basic in Render before then (about $6/month) to keep the data. Upgrading the web service to Starter (about $7/month) removes the sleep.
- The first sync on the free tier takes about 20–30 minutes. Keep the app tab open while it runs; the page polling keeps the server awake.
