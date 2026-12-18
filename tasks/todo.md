# Price Tracker — Todo

## Current Status

Deployed and live at `prices.schultzsolutions.tech` (CT 302, `192.168.1.166:3100`). GitHub: `andrewschultzw/price-tracker` (private). DB persists through deploys with automatic backups. Proxmox snapshot taken 2026-04-09.

**Scale:** ~20 trackers across multiple retailers, multi-seller support live.

**Notification channels configured:** Discord, self-hosted ntfy (CT 115 at `ntfy.schultzsolutions.tech`), generic webhook.

**Test coverage:** 184 tests total (123 server + 61 client) across scrape pipeline, notification channels, crypto, retry logic, dashboard sort, tier celebrations.

---

## Open items

### Placeholder product names (2026-12-17)

A made-up name ("Amazon Product B0...") from an API client was frozen as a public page's display name. Fixed: a priced primary-seller scrape replaces a placeholder tracker name and page name with the page's own title, and public pages show "<Store> product (name not available)" for any placeholder left.

- [ ] Debt: `decodeEntities` in `scraper/strategies/product-title.ts` throws a RangeError on an out-of-range numeric entity (`&#99999999;`), which fails that scrape; it also decodes `&amp;lt;` twice.
- [x] ~~Debt: the slug (`/p/amazon-product-b0...-abc123`) still carries the product id of a placeholder page.~~ Fixed in `fix/public-product-names`: a page has a key-only slug until a scraped title names it (the feed's `normalized_url` still shows the store path, as for every product).
- [ ] Debt: the Amazon `#productTitle` rule stops at the first inner `</span>`, and runs on every host, not only Amazon's.
- [ ] Later: an out-of-stock page also carries a title; a product that stays out of stock keeps its placeholder tracker name, and its public page keeps the neutral "<Store> product" label (and stays off Deals and the sitemap) until a priced scrape.

### Public names from scraped titles only (2026-12-18)

A public page took its name and slug from the first tracker's own label. Fixed in `fix/public-product-names`: `public_product_slugs.product_title` (v34) is set only from a scraped title; until then the page has a key-only slug, a neutral "<Store> product" label, and is left out of Deals and the sitemap. The first title renames the slug once, with a 301 from the old one; v34 moved every label-bearing slug the same way.

- [x] ~~Debt: the tracker CSS-selector scrape path returns `title: null` (`scraper/extractor.ts`), so a product only that path can price never gets a public name, and stays off Deals and the sitemap.~~ Fixed in `fix/css-selector-titles`: the CSS-selector page load also reads the title from the same page; a failed title read keeps the price. #134's review: the title is read only from the requested product's own page (no title after an error status or no response, a bot check, a redirect to another key, or a navigation after the load), and only from product markup (Amazon's title element or a JSON-LD Product name, never og:title or `<title>`), so a "no longer available" page that answers 200 names nothing. A store with no product markup gets no title from this path.
- [ ] Debt (pre-existing, noted in the CSS-title review): the CSS-selector page load (`scraper/strategies/css-selector.ts`) has no page-wide timeout, unlike `loadPage` in `browser.ts` (20s default, 60s cap); a page that wedges after domcontentloaded can hang `page.$`, `textContent()` or `content()`. Wrap it the same way. (#134's review L4: the title read added one more such await, `page.content()`; bounding it alone with a short race that keeps the price would also do.)
- [ ] Debt (pre-existing, noted in the CSS-title review): the CSS-selector path returns the requested URL as `finalUrl`, not `page.url()`, so after a redirect its price is filed under the requested URL's key (the title no longer is: a redirected load gives no title). The main path re-keys by the page actually loaded. Changing it also changes the primary seller's re-normalisation in cron, so it needs its own change.
- [ ] Debt (#134 round-3 review): `extractProductMarkupTitle` (`scraper/strategies/product-title.ts`) accepts a Product nested anywhere in JSON-LD, so a recommendations strip or category list (an ItemList of Products) on a "no longer available" page answering 200 at the product's own URL can name the page after the first recommended product. Rare (needs a 200 soft-404, embedded ItemList JSON-LD and a selector matching in the strip). For the CSS path, accept a Product only at the top level or directly in `@graph`.
- [ ] Debt (#134's review L6, pre-existing on the main path): `adoptScrapedTitle` (`db/tracker-title.ts`) replaces a page's `product_title` whenever a new read differs. Two read paths (CSS selector and the main pipeline) or a selector that misses some of the time can read different titles from one product (a script-injected og:title, a late-rendering title span), so the display name can flip between checks. The slug doesn't churn. Consider requiring two matching reads before replacing a title.
- [x] ~~Debt (pre-existing, noted in review): two trackers on keys that resolve to one product (a short link and its full URL) get two public pages; once both are titled, both are listed in the sitemap.~~ (Deals was never affected: it joins pages on the tracker's current key, so it only ever reached the page that owns the full URL.) Fixed in `fix/merge-duplicate-pages`: when a re-key lands on a key another page owns, the tracker's page folds into that page (its slug, and old slugs pointing at it, 301 there; the winner keeps its own title, and the folded page's title is not copied; a winner with no tracker adopts this one). A page another tracker is still on never moves or folds: it stays, bound to the oldest such tracker, and the re-keyed tracker uses (or gets) the page for its new key, since a key change can also be a primary seller swapped to another store. Migration v36 folds the duplicates made before, the same way.
- [ ] Deploy note (v36, `fix/merge-duplicate-pages`): folded pages are deleted, not kept; their slugs redirect, and an older build still follows those redirects (same table). After a rollback, the older build leaves a tracker's page on its old key again when the new key is taken (a duplicate), and the tracker already has the new key, so no later re-key folds it: before re-deploying, delete `schema_migrations` row 36 so v36 reruns (it is idempotent).
- [ ] Debt (item C, #129 L2): a tracker that is the only one on its page's key and whose primary seller is swapped to another store's product still takes its page along: moved to the new key, or folded into the new key's page with its slug redirecting there. C settles what a titled page does then.
- [ ] Debt (`fix/merge-duplicate-pages` review L1): a page stays while any tracker is still on its key, so if that tracker never re-keys (paused, or a CSS-selector tracker, whose scrape reports the requested URL as the final one) a short link and its full URL keep two pages, both in the sitemap once titled. Fold once the remaining trackers' URLs are known to resolve to the winner's key, or re-key CSS-selector trackers too.
- [x] ~~Debt (found in #129's browser smoke): the server log carries users' tracker names.~~ Fixed in #133 (`fix/no-tracker-names-in-logs`): the log lines in cron, AI copy and the purchase arm now log ids only, and the logger drops any top-level `trackerName`. Follow-up `fix/names-in-logs-followups`: the email and Discord purchase-arm senders take and log the tracker id too (#133 only dropped the name from email's lines), Discord's non-OK arm reply is now logged (status only), and every changed line has a test.
- [ ] Debt (noted in #133's review): other user-chosen labels are still logged: the API token name (`routes/api-tokens.ts`, `name`) and the web-push device label (`routes/web-push.ts`, `device_label`). Same kind of private label as a tracker name; log the ids only.
- [ ] Debt (noted in the names follow-up review): web push's shared sender (`notifications/web-push.ts` `dispatchToAllSubs`) logs `user_id` and `subscription_id` but no tracker id, for price alerts and the purchase arm alike. No name leaks; tracing a failed push to its tracker goes through `purchase_arm_dispatched` or the alert log. Pass an optional tracker id through.
- [ ] Debt (pre-existing, noted in the names-in-logs review): a rejected notification request logs the receiver's reply text (`webhook.ts` price alert and purchase arm, `discord.ts`, ntfy's `publish`). A user's own receiver that echoes the request puts the tracker name (and the rest of the payload) in the log. Log the status and reply length only.
- [ ] Debt: `public_product_slugs.display_name` is now always `''` and unread; drop the column in a later table rebuild (kept so v34 stays additive on the live DB).
- [x] ~~Debt (#128 review L3): a drop of 0.1-0.49% rounds to 0 and reads "At threshold" on Deals.~~ Fixed in `fix/deals-under-one-percent` (wording OK'd by Andy 2026-12-18): any price below the threshold that rounds to 0% reads "<1% below threshold"; "At threshold" only when the price equals it.
- [ ] Debt (pre-existing, noted in the "<1%" review): at the other end, a drop of 99.5% or more (a near-zero misread, e.g. $0.01 on a $100 threshold) rounds up to "100% below threshold" on Deals, though the feed needs `price > 0`. Say ">99% below threshold" there.
- [x] ~~#128 review L4: an alert row with `price = 0` (from before cron's zero-price gate) passed the deal rule and read "100% below threshold".~~ Fixed in `fix/public-product-names`: the feed query requires `price > 0`.
- [ ] Deploy note (#129 review L1): after a rollback to a build without v34, pages made during the rollback get label slugs and names again, and v34 won't rerun on re-upgrade because version 34 is recorded. Before re-deploying, delete `schema_migrations` row 34; v34 is idempotent, so the rerun is a no-op for pages it already moved.
- [x] ~~Debt (#129 review L5): `public_product_slug_redirects.old_slug` keeps each old label-bearing slug in plain text.~~ Fixed in `fix/hash-old-slugs` (migration v35): old slugs are stored as `h1:` + HMAC-SHA256 under a sub-key of `SETTINGS_ENCRYPTION_KEY` (a plain hash could be reversed by guessing the label), and lookups hash the requested slug. No expiry. Existing backups still hold the plain text; that's Andy's call.
- [ ] Debt (test flake, seen twice 2026-12-18): rate-limit tests fail now and then under full-suite load and pass alone. `auth.change-password.test.ts` "limits attempts per user" (on #136), and earlier a password-reset rate-limit test got 400 where it expected 429 (on #131). Likely timing or shared limiter state between requests under load; find the cause rather than retrying.
- [ ] Deploy note (v35, `fix/hash-old-slugs`): after a rollback to a build without v35, that build can't read the hashed rows, so old label slugs 404 while it runs (live pages are unaffected), and any redirect it writes is plain text. On re-deploying, v35's pass runs again on every start (from `fix/merge-duplicate-pages`), so no `schema_migrations` row needs deleting: hashed rows are skipped, and a plain row the older build wrote for a slug that also has a hashed row replaces it (the plain one is newer). Rotating `SETTINGS_ENCRYPTION_KEY` 404s every old slug (see docs/deployment.md). Keep the backup taken before the first v35 deploy until old links are confirmed to redirect: under a wrong key the rows are hashed for good, and only that backup restores them. Freed DB pages and the WAL keep the plain text until overwritten.

### In flight — account security: sessions, change password, admin-approved reset (2026-12-16)

Three stacked PRs. Andy said yes to the design on 2026-12-16.

- [x] PR A `fix/auth-session-revocation`:
  - a per-user `token_version` in the access token, checked on every request (along with the active flag and the role read from the database);
  - API keys of deactivated users refused;
  - one `setUserPassword` function;
  - the admin reset revokes the user's API keys;
  - the admin reset is refused for one's own account (409);
  - login re-checks the user after bcrypt, so a reset that lands meanwhile wins.
- [x] PR B `feature/change-password`:
  - `POST /api/auth/change-password` (session cookie only; current password required; per-IP and per-user limits). It ends every other session and keeps this browser signed in, and can optionally revoke API keys.
  - `must_change_password` (migration v32) is set by the admin reset. Until the user changes their password, the server refuses everything but `/me` and the change itself (403 `password_change_required`).
  - Client: a bare `/change-password` page and a Settings "Password" card.
- [x] PR C `feature/admin-approved-password-reset`:
  - `/forgot-password` says the same thing for every address and records a pending request (migration v33) only for an active account; admins get a push.
  - An admin approves in Admin → Password resets. That emails a one-hour, one-time link to the account's stored address. Using it sets the password, ends every session, revokes API keys and sets `email_verified_at`.
  - A link stops working if the password changes some other way. The check compares a fingerprint of the password hash, not `token_version`, which an attacker can bump by tripping the change-password limit.
  - Requests expire after 7 days; rows are deleted after 180. There are per-IP and per-address limits, and no IPs are stored.
- [x] Small PR after C, from the log-leak review (#124):
  - (a) An unparseable saved URL's raw text is logged as `host` (`net/egress.ts`). Log a fixed reason, plus the scheme and host only when the URL parsed.
  - (b) `api_token_auth_failed` logs the first 8 characters of a failed key. Drop it, or cut it to 4 once the prefix format is checked: keys are `pt_` plus random text, and the 8-character prefix is also what Settings shows.
- [x] Debt (found in PR A's smoke test): `appErrorHandler` logged body-parser's JSON SyntaxError, which carries the raw request body, so a malformed login or register body logged the password. Fixed in #121: the logger's err serializer drops request bodies.
- [ ] Debt: `server/src/auth/rate-limits.test.ts`, "renewal rate limit / another spelling of the path", sometimes fails in a full server run but passes alone. This happened in 2 of 4 full runs during PR A, on two spellings (`/REFRESH` and `/refresh?x=1`); neither the file nor `rate-limits.ts` changed. It looks timing-sensitive under load. `purchases.test.ts` "removes the purchase…" failed once in the same way.
  - Likely cause found (2026-12-18, `fix/test-misrouted-replies`): on macOS, supertest's app listened on `::` and was fetched at 127.0.0.1, so another process on 127.0.0.1 at the same port could answer the request (a detector caught 2 such replies in 6 full runs; 0 in 36,154 replies after the fix). `server/vitest.setup.ts` now serves supertest apps on 127.0.0.1 only. Close this once full runs stay clean.
- [ ] Debt: `server/src/net/egress.test.ts` binds its fixture on `::` and fetches it at 127.0.0.1 (same macOS hazard); it also needs `[::1]`, so split the IPv6 case out before moving it to 127.0.0.1.

### In flight — patient browser, Phase 1 (price-tracker side, flag off)

A separate box with a real Chromium checks opted-in hosts that block the server
(Home Depot first) and posts the rendered HTML back; price-tracker classifies and
extracts. Off unless `BROWSER_BOX_ENABLED=true`.

- [x] `extractFromHtml(html, finalUrl, opts)` split out of `extractPrice`; homedepot.com joins the regex-unsafe hosts (store-card promo copy fooled the regex)
- [x] Migration v26: `tracker_urls.fetch_via`, `browser_jobs`, `browser_box_loads`, `browser_box_hosts`, `browser_box_state`
- [x] Settings from env, read per call: flag, token hash, allowed IP, hosts, budget/caps/gaps/window/TZ, challenge wait
- [x] Routing: admin-owned, non-Shopify sellers on opted-in hosts → `browser_box` (fresh start); back to `server` when the host/flag is off (re-park known blocked hosts); routed at enqueue time too
- [x] `getDueTrackerUrls` skips box sellers; Check Now / confirmations queue a box job instead of a server fetch
- [x] Planner: one job per seller per local day at a random time in the daytime window
- [x] Claim pacing: one at a time, global gap + jitter, daily budget, per-host gap and daily cap (counted in page loads), host pause, lease expiry
- [x] Verdicts: ok / challenge / denied, reusing `isBotCheckPage` plus DataDome, PerimeterX and Akamai markers
- [x] Challenge: job waits for Andy, seller shows "Waiting for you to verify <host>", ntfy ping once per host per day in the window; resumes when the box re-posts a clean page
- [x] Denied: host backoff 1/3/7 days with a note
- [x] API `/api/browser-box/*`: claim, heartbeat, result, abandon, status — service token (sha256 on server, timing-safe), optional IP allowlist, 404 when off or proxied
- [x] Tests with the made-up Home Depot fixture only; gates; Opus review (3 rounds); PR #95, CI green
- **Review:** the reviewer's main catch was a race in which a just-added seller could be loaded by the server and left "blocked" on the box, never planned again. The fix routes at enqueue time, and the tick repairs any it missed. Manual smoke: a local server with the flag on, the box played with curl (claim → challenge → solved page, gzipped), and 42.97 recorded from JSON-LD.
- [ ] Debt: a tracker's own CSS selector isn't applied to box pages (the server path tries it first; `extractWithCssSelector` loads the page itself). Apply it to the posted HTML when a box tracker needs one.
- [ ] Later: admin UI for box status / opted-in hosts (env + `/api/browser-box/status` for now); an offline alert when the box hasn't been seen in daytime.
- [ ] Later (Andy, 2026-12-14: "possible later option"): Home Depot **store** price instead of the online price. The server HTML's price (JSON-LD and the Apollo `pricing` entry for the online store) is the online one. Check whether the rendered DOM/hydrated Apollo cache carries a price keyed to the selected store; if so, a small Home Depot helper prefers it and records the store on the seller.

### In flight — patient browser, Phase 3 (the box: worker + companion extension)

- [x] `patient-browser/worker`: Node 20, no dependencies; claims one job at a time, heartbeats, gives a job back when no page comes, posts pages gzipped, keeps human-check jobs waiting; local API on 127.0.0.1 behind `X-PB-Key` (no CORS, so pages can't call it)
- [x] `patient-browser/extension`: MV3, no build; opens the worker's URL in a normal tab, dwells 8-20 s, reads the rendered page, posts it; keeps a human-check tab and re-reads it on navigation and every 5 min; closes a tab stuck loading
- [x] `patient-browser/deploy`: reference systemd units (worker, Chromium with the extension, sandbox on, no automation flags) and Chromium policies (no sync, passwords or autofill)
- [x] CI job on Node 20 for the box code
- [x] End-to-end on localhost with a real Chromium (`--load-extension`): challenge kept, refresh re-read, price recorded
- [x] Opus adversarial review, 3 rounds. Round 1: 4 important and 6 minor findings, all fixed. Round 2: 4 minor findings, all fixed. Round 3: clean, with one minor finding (next item).
- [x] PR #96 (merged, d74dedd)
- [x] Debian 13 Chromium check on the box (Archy, 2026-12-15): the policy blocks unpacked extensions, so the route is a policy force-install. The role packs a CRX with its own key and serves it on 127.0.0.1. Its test passed: installed by policy, no disable reasons, service worker running.
- [x] Follow-ups:
  - an extension reload or in-place update keeps its still-open tabs (same page, by exact URL), instead of orphaning them; this was the round-3 minor;
  - a failed `config.json` read is retried, not cached;
  - the manifest `key` is dropped;
  - the README and reference units now match the box (`pbworker`, `/etc/patient-browser/worker.env`, force-install, the reinstall-when-idle update);
  - the flaky server test "checks the token before reading a large body" (ECONNRESET in about 1 run of 5) is replaced by a race-free one.
- [ ] Follow-up PR: Opus review, CI, BigBoss merges
- [ ] First-start checks in the remote view (sandbox on, `navigator.webdriver` false, Home Depot store set), then the CT302 `BROWSER_BOX_*` env change (Andy's yes)

### In flight — 2026-05-11

- [x] **Retailer-blocked status (Akamai 403 / Cloudflare 403 etc.)** ~~New Home Depot tracker hit `HTTP 403 from www.homedepot.com` on all 3 scrape attempts.~~ **Done 2026-05-11:** diagnosis confirmed Akamai (`server: AkamaiGHost`) blanket-blocking CT 302's egress IP `167.253.135.140` — homepage curl 403s too, same class as Best Buy. First-class `'blocked'` status now lives end-to-end. 38 new tests, 764+115 passing.

  Shipped:
  - [x] Migration v17 widens status CHECK via `db.unsafeMode(true)` + `PRAGMA writable_schema` + `UPDATE sqlite_schema` (rebuild-the-table approach hit FK cascade issues — `foreign_keys` pragma is a no-op inside a transaction). Lessons captured.
  - [x] `schema.ts` fresh-install schema + TS unions updated in `queries.ts` / `projects/types.ts` / client `types.ts`.
  - [x] New `isRetailerBlock(status, headers)` in `browser.ts` matches `AkamaiGHost` (403/429) and `cloudflare` + `cf-mitigated` (403). Throws `ScrapeError` with new `retailerBlocked: true` flag.
  - [x] `checkTrackerUrl` error handler: `retailerBlocked` → `status='blocked'`, resets `consecutive_failures`, suppresses error alert, logs at warn.
  - [x] `getDueTrackerUrls` filters `tu.status NOT IN ('paused', 'blocked')` — cron stops re-checking. Manual "Check Now" still works (in case the block lifts).
  - [x] `refreshTrackerAggregates` rolls all-blocked → `'blocked'`; mixed (blocked + active) stays `'active'` so the working seller's price still surfaces.
  - [x] Known-blocked-host list (`homedepot.com`, `bestbuy.com`) in `scraper/blocked-retailers.ts`. `createTracker` and `addTrackerUrl` auto-mark sellers from those hosts as `'blocked'` at insert time.
  - [x] `StatusBadge` adds amber `"Retailer blocked"` badge (ShieldOff icon). `isErrored()` excludes blocked sellers (server's `errored_seller_count` SQL already excluded them because we reset `consecutive_failures` to 0).
  - [x] Tests: scraper detection (Akamai 403/429 + Cloudflare cf-mitigated), migration v17 (CHECK widening + rejection of unknown values + row preservation), aggregate roll-up, auto-block on creation, host-match safety (case, substring lookalikes).
  - [x] `tasks/lessons.md` updated with both patterns (WAF IP-block diagnosis shortcut + SQLite writable_schema migration trick).

### New — 2026-05-29

- [ ] **Tighten up OpenClaw.** CT 301 has been powered off for a while; the integration is unreliable when it is up. Harden the whole loop: container uptime/restart policy, gateway health, the `price-tracker` create skill, and the silent-zombie failure mode (see `feedback_openclaw_zombie` memory). Goal: OpenClaw is dependable enough to trust as a real input channel — or we consciously decide to scale back what depends on it. Brainstorm scope at session start; may warrant its own todo file under the OpenClaw project rather than living here.

- [ ] **Autonomous purchasing (buy-on-trigger) — v1 built on `feature/autonomous-purchasing`, [PR #43](https://github.com/andrewschultzw/price-tracker/pull/43) (CI green), DEPLOYED to CT 302 prod + browser smoke PASSED 2026-05-31; MERGED via PR #43 on 2026-06-01.** Per-tracker "arm for purchase" → on threshold cross an armed Amazon tracker creates a one-time owner-approved purchase intent + a purchase-arm notification (all 5 channels: Discord/ntfy/web push/email/webhook) with a one-tap `/buy/<token>` link → owner approves → handed to the Amazon `/dp/<ASIN>?tag=` product page (no stored payment, no checkout automation; legacy add-to-cart URL dropped — see below) → "Did it go through?" closes the loop, reusing the existing `createPurchase()` ledger. Spec: `docs/superpowers/specs/2026-05-31-autonomous-purchasing-design.md`. Plan: `docs/superpowers/plans/2026-05-31-autonomous-purchasing.md`. Migration v19 (`purchase_intents` + `buy_armed`/`buy_quantity`). Safety: armed+one-tap-confirm (the tap is the spend control), one-open-intent-per-tracker, atomic/transactional state-gated resolution, re-arm cooldown, auth-gated owner-only `/api/buy/*` (404 on non-owner), arming runs post-plausibility-guard. Server 881 tests + client 131 tests + extension 50 + all builds green; per-task spec/quality/security reviews + final holistic review done.
  - [x] **Real-browser render smoke — DONE 2026-05-31.** Headless Chromium on CT 302 (throwaway instance on :3101, fresh DB, prod untouched) rendered `/buy/:token` (armed + approved states) and the TrackerDetail "Arm for purchase" card with **zero console errors**; screenshots visually confirmed. Branch deployed to live prod via `deploy.sh` (bundle-hash verified, migration v19 applied, service active).
  - [x] **Amazon handoff validated + fixed — DONE 2026-06-01 ([PR #44](https://github.com/andrewschultzw/price-tracker/pull/44)).** Real-browser test (CT 302 Chromium, 4 live ASINs) showed the legacy `/gp/aws/cart/add.html` URL 302-redirects to an Amazon **Associates sign-in wall** (not dead/404, not bot-blocked — repurposed behind Associates auth), so a normal shopper gets a login page with no item. Switched the handoff to the confirmed-working `/dp/<ASIN>?tag=` product page (`buildAmazonBuyUrl`, field `cartUrl`→`buyUrl`, copy "Open on Amazon" + hint). Deployed to prod + re-smoked (approve API returns the `/dp/` URL; page renders clean, zero console errors).
  - [ ] **v2 (separate spec):** autonomous checkout — removes the per-purchase tap. The cumulative-wallet/per-item/recurring spend envelope becomes the mandatory autonomous-overspend guardrail and gates graduation. Plus stored/tokenized payment, checkout bot-defenses, retailer ToS, order-confirmation signal.
  - [ ] **Deferred fast-follows:** a DB partial-unique index for one-open-per-tracker (currently read/route-layer + atomic-gate enforced; fine while cron is single-threaded); end-to-end arming test through `firePriceAlerts` (currently unit-tested on `maybeArmPurchase` directly). (Email + generic-webhook purchase-arm builders are now DONE — all 5 channels covered.)

### Priority: next big bets

- [x] **AI Buyer's Assistant.** ~~Claude API integration that turns the price chart into an advisor.~~ **Done 2026-05-04:** rules-judge / LLM-narrate pattern. Pure signals + verdict (zero IO, fully unit-tested), Anthropic Haiku 4.5 client wrapper with retry/validation/kill switch, ephemeral-cached prompt builders with hallucination guard, generators that compose all the pieces. Wired into the cron path as fire-and-forget on price change; alert copy across all 4 channels with 3s timeout fallback to plain template; nightly backfill cron for summaries. New env: `AI_ENABLED` (default false), `ANTHROPIC_API_KEY`, `AI_MODEL`. Migration v8 adds 8 AI columns to `trackers`. UI: BUY/WAIT/HOLD verdict pill on every card, AIInsightsCard above the chart on TrackerDetail. Server tests 280 → 364 (+84). Estimated cost ~$0.20/month at current scale. Spec: `docs/superpowers/specs/2026-05-04-ai-buyers-assistant-design.md`. Plan: `docs/superpowers/plans/2026-05-04-ai-buyers-assistant.md`. [PR #11](https://github.com/andrewschultzw/price-tracker/pull/11).

  **Carry-forward — done 2026-05-06 in [PR #14](https://github.com/andrewschultzw/price-tracker/pull/14):**
  - [x] Rename `ai_verdict_failures_24h` → `ai_verdict_failures_total` in `/api/health`.
  - [x] `generateSummaryForTracker` now increments `ai_failure_count` on failure (symmetric with verdict path).
  - [x] `community_low` wired into `loadSignalsForTracker` via `getOverlapForTracker` — Claude now sees the cohort signal.
  - [x] Dead `config.aiEnabled` field deleted; added NB comment in `config.ts` to prevent re-introduction.
  - [x] `updateTrackerAIVerdict` arg type tightened from `tier: string` to `tier: VerdictTier` + `reasonKey: ReasonKey`.

  **Verdict backfill cron — done 2026-05-06 in [PR #16](https://github.com/andrewschultzw/price-tracker/pull/16):** nightly sweep at 03:00 CT now also backfills missing/stale verdicts (previously only summaries). New `aiVerdictStalenessDays: 7` config. Server tests 511 → 520.

- [x] **Project / Bundle tracker.** ~~Multi-tracker "baskets" with a combined budget target.~~ **Done 2026-05-05:** new `projects` + `project_trackers` + `project_notifications` tables (migration v9), basket aggregation with eligibility checks (per-item ceilings, item count, total target), per-channel fanout, AI commentary on basket alerts, BasketMembersTable with verdict pills + ceiling editor. Channel fanout extended to support project-scoped notifications alongside per-tracker. Spec: `docs/superpowers/specs/2026-05-05-bundle-tracker-design.md`. [PR #12](https://github.com/andrewschultzw/price-tracker/pull/12).

- [x] **PWA + Web Push (the PWA half of the third big bet).** ~~Service worker + manifest + `<WebPushSettings>` Settings UI.~~ **Done 2026-05-05:** plain-JS service worker for push + click handling, web app manifest with theme/icons, WebPushSettings 5-state UI + devices list, per-device subscription model with auto-cleanup on 410/404, web_push as 5th channel in `firePriceAlerts` + basket-alert fanout, channel-level cooldown via `web_push_cooldown_hours`. Migration v10 (`web_push_subscriptions`) + v11 (extends `project_notifications.channel` CHECK to include `web_push`). Spec: `docs/superpowers/specs/2026-05-05-pwa-web-push-design.md`. [PR #13](https://github.com/andrewschultzw/price-tracker/pull/13).

- [x] **Browser extension (the extension half of the third big bet).** ~~Chrome MV3 extension, sideload-only for v1, one-click "Track this" from any retailer page via toolbar icon + right-click context menu.~~ **Done 2026-05-06:** new `extension/` workspace (Vite + @crxjs/vite-plugin + TypeScript MV3) with toolbar icon + right-click context menu, popup confirmation form, "Already tracking" state on revisit (60s `chrome.storage.session` cache), loading spinner, options page for token paste-in. Server-side per-user API tokens feature (Settings → Connected Apps): migration v12 (`user_api_tokens` table), SHA-256 hashed at rest with soft-delete, plaintext shown once. `apiKeyMiddleware` extended to accept user-issued tokens alongside the existing global env var. Server tests 488 → 511 (+23). Client tests 76 → 80 (+ component test infra: testing-library + jsdom). New extension test suite at 7 tests (message guards + normalize-url parity with server). Spec: `docs/superpowers/specs/2026-05-06-browser-extension-design.md`. Plan: `docs/superpowers/plans/2026-05-06-browser-extension.md`. [PR #15](https://github.com/andrewschultzw/price-tracker/pull/15).

  **v2 / future additions (not in v1):**
  - [ ] **Chrome Web Store distribution.** Promote v1 sideload to a public Web Store listing — $5 dev fee, screenshots, privacy policy, ~1-3 day review per update. Worth doing once v1 is stable.
  - [ ] **Firefox MV3 compat.** Different polyfills (`browser.*` vs `chrome.*`), different signing, AMO listing. Only if there's actual demand.
  - [x] **Element picker / point-and-click CSS selector capture.** ~~Content script overlay where the user clicks the price element to extract a selector.~~ **Done 2026-05-13:** new on-demand content script `extension/src/content/picker.ts` injected via `chrome.scripting.executeScript` (rides on `activeTab` permission, NO `<all_urls>` host_permissions added). 2px sky-500 outline on hovered element, live selector preview in floating tooltip, click commits via `@medv/finder` (~3.4KB gzipped). Result stored in `chrome.storage.session` keyed by URL; popup pre-fills the CSS field one-shot on next open with a "Picked from page — matched '$X.XX'" hint. Esc / right-click cancel. New `extension/src/lib/price-shape.ts` provides conservative price-text detection (rejects "Some Product $129" false positives). The picker.ts source declares in `content_scripts` with a never-matching `.invalid` pattern so @crxjs bundles it without auto-injecting; service worker reads the hashed bundle path from `chrome.runtime.getManifest()` at runtime. 13 new tests. Extension counts: 37 → 50. [PR #36](https://github.com/andrewschultzw/price-tracker/pull/36).
  - [ ] **Live in-page price preview** in the popup (the explicitly-rejected "Option C" from the click-flow brainstorm). Inject a content script on supported retailers to extract the current price/title from the live DOM, show in popup before confirming.
  - [ ] **Quick-edit / delete trackers from the popup.** Right now popup is write-side only — re-visit on a tracked URL shows "Open in Price Tracker →". Could expose threshold edit + delete inline.
  - [ ] **Add-to-Project flow from popup.** "Which bundle?" dropdown after Add succeeds — drops the new tracker straight into a Bundle Tracker project.
  - [ ] **Toolbar badge / icon coloring.** Light up the icon on supported retailer hosts; show "tracking" badge if URL is already tracked. Requires a tab-update listener and either a host_permissions broadening or a periodic dup-check refresh.
  - [ ] **Keyboard shortcut** (`Alt+Shift+T` or similar). Easy add via manifest's `commands`. Skipped in v1 because most users never learn extension shortcuts.

  **v1 fast-follows from final review (sub-threshold but worth tracking):**
  - [x] **`appendToCache` race window.** ~~Two popups simultaneously calling CREATE could lose one cache append.~~ **Resolved by v2 refactor 2026-05-09:** the post-CREATE path now does `invalidateTrackerCache()` + immediate `getCachedTrackerList()` re-fetch instead of in-place append. Concurrent CREATEs converge to the correct list within ~60s TTL regardless of interleaving — no append to lose.
  - [x] **No drift detection on `extension/src/types/api.ts`.** ~~Hand-mirror with no automated parity test.~~ **Done 2026-05-13** in extension v2.1 cleanup: new `extension/src/types/api.parity.test.ts` reads both source files at test time, extracts `interface Tracker` field names, and asserts (a) every extension field exists on the server, (b) every server field is either mirrored or explicitly listed in an `IGNORED_SERVER_FIELDS` set, (c) the ignored list has no stale entries. New server fields force a one-line decision (mirror or ignore-with-reason).
  - [x] **VALIDATION errors leak raw zod JSON to popup UI.** ~~`URL doesn't look right ({"fieldErrors":{...}}).`~~ **Resolved in earlier popup polish:** `errorText` already ignores `_detail` for every case (popup.ts:236) — `showError` only renders the friendly string. The raw zod payload still arrives as `resp.detail` but never gets rendered. No code change needed.
  - [x] **`errorText(code: string)` should be `errorText(code: ErrorCode)`.** ~~Loses exhaustiveness checks.~~ **Resolved in earlier popup polish:** already `errorText(code: ErrorCode, _detail?: string)` (popup.ts:236) with `const _exhaustive: never = code;` in the default branch. Adding a new `ErrorCode` would fail compilation as intended.
  - [x] **Hostname display can show non-hostname strings.** ~~`new URL('chrome://settings').hostname === 'settings'`.~~ **Done 2026-05-13** in extension v2.1 cleanup: new `extension/src/lib/url-guard.ts` with `unsupportedReason()` checks protocol (http/https only) AND DNS-shape hostname regex. `popup.ts main()` calls it before the form render — non-product pages get the new `tpl-unsupported` template with a clear "Can't track this page" message and a hint to open a real retailer URL. 11 unit tests covering chrome://, about:, file://, javascript:, localhost, IP literals, malformed input, and the happy path.
  - [x] **Spec drift: global key path kept plaintext compare instead of hash-compare.** ~~Spec says hash-compare; impl uses plaintext.~~ **Resolved in spec:** `docs/superpowers/specs/2026-05-06-browser-extension-design.md:75` explicitly documents the deviation with a security justification (`timingSafeEqual` over plaintext is constant-time and the env-var key has known length, so hash-compare adds no real security). Spec matches implementation already.

### Priority: future portfolio

- [x] **Public product pages.** ~~Anonymous aggregated history at `/p/<slug>`.~~ **Done 2026-05-06:** migration v13 (`public_product_slugs` table) backfilled at migration time + auto-created on each new tracker. Public API at `/api/public/products/:slug` (no auth, 15-min cache, daily-aggregated MIN price across all users tracking the same `normalized_url`). Sitemap.xml at root, robots.txt allowing `/p/*`. New PublicProduct page outside the auth wrapper with simplified header + meta/OG tags. Privacy: aggregated-only, no user counts, no usernames. [PR #19](https://github.com/andrewschultzw/price-tracker/pull/19) + [PR #26](https://github.com/andrewschultzw/price-tracker/pull/26) (discoverability: top-nav link, cross-link from `/p/<slug>`, Settings nudge).
- [x] **Community deal feed.** ~~Opt-in anonymous trending feed.~~ **Done 2026-05-06:** `/deals` route + `/api/public/deals` endpoint. Per-user opt-in via Settings → Community card (`share_in_deal_feed` setting). Sorted by `(threshold-price)/threshold` desc, last 7 days, 50 max. One entry per product (most recent notification wins). Reuses `public_product_slugs` for stable links to `/p/<slug>`. 5-min cache. [PR #20](https://github.com/andrewschultzw/price-tracker/pull/20).
- [x] **Stock + refurb tracking.** ~~Amazon Warehouse, Newegg refurb, Best Buy open-box.~~ **Done 2026-05-06:** new `condition` enum on `tracker_urls` (migration v14, default `'new'`). UI dropdown in AddTracker + TrackerDetail. Alert messages append condition tag (e.g., `$239 (Warehouse)`) when winning URL is non-`'new'`. No new scrape adapters needed. [PR #23](https://github.com/andrewschultzw/price-tracker/pull/23).
- [x] **Doorbuster mode.** ~~Prime Day / Black Friday cadence escalation.~~ **Done 2026-05-06:** 3 new nullable columns on `trackers` (migration v15: `doorbuster_start_at`, `doorbuster_end_at`, `doorbuster_interval_minutes`). When current time is inside the window, scheduler uses the doorbuster interval. UI on TrackerDetail to set/clear; `⚡ Doorbuster` badge on tracker card when active. [PR #25](https://github.com/andrewschultzw/price-tracker/pull/25).
- [x] **Confidence-scored alerts.** ~~"12-month low, 3rd time this year, holds for ~3 days."~~ **Done 2026-05-06:** pure deterministic layer on `computeSignals` returning HIGH/MEDIUM/LOW + 1-2 reasons. Renders as channel-specific prefix + reasons line across all 5 channels. Zero API cost; AI alert-copy prompt receives confidence as cached context. Plus per-channel suppression (`{channel}_min_confidence` setting: All deals / Good deals only / Strong deals only). [PR #18](https://github.com/andrewschultzw/price-tracker/pull/18) + [PR #21](https://github.com/andrewschultzw/price-tracker/pull/21).
- [ ] **Natural-language query via OpenClaw.** "When was the LG monitor cheapest this year?" Discord DM hits a NL query endpoint. Extends the existing OpenClaw skill (currently create-only).
- [ ] **Apple Watch / iOS widget.** Glanceable status of trackers near target.
- [x] **Wishlist / gift mode.** ~~Share wishlists; recipient can't see what's been bought.~~ **Done 2026-05-07:** per-user implicit wishlist with anonymous claim flow. Migration v16 adds `users.wishlist_share_token`, `trackers.is_wishlisted`, `wishlist_claims` table. Owner toggles `is_wishlisted` per tracker via TrackerDetail; Settings → Wishlist card generates a shareable `/wishlist/<token>` URL. Privacy: owner is claim-blind, public response hides `threshold_price`, anonymous claim with claim_token saved in claimer's localStorage for "I changed my mind" un-claim. [PR #27](https://github.com/andrewschultzw/price-tracker/pull/27).
- [x] **Affiliate revenue layer (Amazon).** ~~Route "Buy" clicks through Amazon Associates etc.~~ **Done 2026-05-13:** `AMAZON_AFFILIATE_TAG` env var (single global, currently `schultzsoluti-20`). Server appends `?tag=<id>` to every Amazon URL in API responses on the way out — pure helper in `server/src/lib/affiliate.ts` handles hostname-suffix matching for `amazon.com` + 14 regional TLDs, idempotent tag replacement, short-link passthrough. Applied at: tracker list, tracker detail, seller URL list (web UI), public wishlist (anonymous click-throughs). Skipped: push channels (clean URLs in notifications), email (Amazon ToS §5(b) prohibits), CSV/JSON exports (clean source data). New `GET /api/public/config` boolean drives the Amazon-canonical disclosure footer on every authenticated and public page. 18 new tests. [PR #34](https://github.com/andrewschultzw/price-tracker/pull/34). Other retailers (Best Buy, Newegg, etc.) deferred — Best Buy/Home Depot are network-blocked anyway, and Newegg's affiliate program is via Impact Radius which needs separate integration.
- [x] **Invite flow + family/friends polish.** ~~Multi-user is already there under the hood; needs onboarding polish.~~ **Done 2026-05-06:** new public `GET /api/auth/invite-info/:code` endpoint validates invite codes on Register page mount (shows inviter name when share_display_name is on, clean reason-specific error for invalid). WelcomeModal on first Dashboard visit when user has zero trackers. Per-user invite quotas (default 3 active unused, admins unlimited) via new `/api/invites/*` routes. New "Invites" Settings card visible to all users with Generate / Copy / Revoke. [PR #22](https://github.com/andrewschultzw/price-tracker/pull/22) + [PR #24](https://github.com/andrewschultzw/price-tracker/pull/24).

### Priority: actually worth doing

- [x] **Test debt from multi-seller session.** ~~Core invariants that could silently break~~ **Done 2026-04-09:** all 4 items closed. 38 new integration tests across `refresh-aggregates.test.ts` (14), `delete-tracker-url.test.ts` (9), `migration-v4.test.ts` (7), and `scheduler/cron-cooldown.test.ts` (8). New `_setDbForTesting()` helper in `connection.ts` lets tests spin up fresh in-memory sqlite instances with full migration runs. The cron-cooldown test is the most valuable — it locks down the defining multi-seller invariant that one seller hitting cooldown does NOT silence a later alert from a different seller on the same tracker. Server tests: 134 → 172.

- [x] **Email notification channel.** ~~Fourth channel reusing Cloudflare+Gmail relay.~~ **Done 2026-04-18:** Gmail SMTP via `alerts@schultzsolutions.tech` Send-As alias (Cloudflare Email Routing + Gmail Send-As, Treat-as-alias mode), nodemailer transport, multipart HTML + plaintext bodies, encrypted `email_recipient` per user, new `POST /api/settings/test-email` endpoint, Settings card with "Send test email" button. 5 new tests in `email.test.ts`. Spec: `docs/superpowers/specs/2026-04-18-email-notification-channel-design.md`. Plan: `docs/superpowers/plans/2026-04-18-email-notification-channel.md`. [PR #3](https://github.com/andrewschultzw/price-tracker/pull/3).

- [x] **Test with 10+ real product URLs.** ~~Integration sanity sweep across retailers.~~ **Done 2026-04-18:** new `npm run canary` dev tool (`server/src/scripts/canary-sweep.ts`) — pulls every active `tracker_urls` row from the prod DB via SSH, runs every extraction strategy against each URL, classifies outcomes as `ok` / `unavailable` / `bot_check` / `no_price` / `fetch_error`, saves intercept HTMLs to `tmp/canary/` (gitignored) for post-mortem. First run covered 25 URLs across amazon / newegg / a.co / amzn.to / ikoolcore / wisdpi / worldwidestereo / walmart. Discovered Walmart uses PerimeterX "Robot or human?" intercept.

- [x] **Raw URL text in egress-refusal logs.** ~~When a saved URL won't parse, `assertAllowedUrl` put its first 100 characters in `EgressBlockedError.host`, which callers log.~~ **Fixed in `fix/log-leaks-egress-and-key-prefix`:** unparseable input and any scheme but http(s) now carry no host and a fixed reason (`user:password` parses with `user:` as its scheme). The same goes for web-push's refused endpoints. `api_token_auth_failed` logs no key characters and only the mount point.
- [x] **Store URLs in scrape logs (debt, found in the log-leak review, 2026-12-16).** ~~`ScrapeError` messages and the `url` / `sellerUrl` / `normalizedUrl` fields put full store URLs (query, userinfo) in the logs.~~ **Fixed in `fix/no-store-url-query-in-logs`:** the logger cuts those fields, and every URL inside error text (message, stack, causes, a plain-string `err`, a top-level `stack`), to scheme, host and path (`lib/log-url.ts`). Scrape errors now quote the URL in the parser's own form (spaces and quotes percent-encoded), so `last_error`, which users see, shows that form; the full URL is otherwise kept there.
- [ ] **Agent-key prefixes in logs (debt, same review).** The stored 8-character prefix of a `ptfa_` agent key (3 random characters) is logged when a key is created or revoked (`routes/admin-feedback.ts`) and when one is rate-limited (`routes/agent-feedback.ts`). `pt_` user keys log only their id. Low risk (32 random bytes, and the admin UI shows the same prefix), but log the key id instead.

### Priority: polish

- [x] **Bundle code-splitting.** ~~Vite is warning at ~650 KB bundle.~~ **Done 2026-04-09:** converted all non-Dashboard pages to `React.lazy()` with a shared Suspense boundary. `PriceChart` (recharts, 347 KB) and `SavingsCelebration` (canvas-confetti, 14 KB) also lazy from their usage sites. Initial gzipped payload dropped 200 KB → 66.6 KB (-67%). Vite's chunk-size warning is gone.

- [x] **Active stat card clickable.** ~~Plain number.~~ **Done 2026-04-17:** 4 of 4 stat cards now clickable. `/active` route shows flat grid of every `status='active'` tracker sorted by `last_checked_at` desc (no category collapse, unlike the main dashboard). 4 new unit tests for `sortByLastCheckedDesc`. [PR #2](https://github.com/andrewschultzw/price-tracker/pull/2).

### Priority: only when it bites

- [ ] **Async routes outside `asyncRoute` (debt, found in the SSRF review 2026-12-15).** Express 4 doesn't catch a rejected async handler, so a throw after an `await` skips `appErrorHandler` and becomes an unhandled rejection (Node 22 exits on those by default). Still unwrapped: `routes/trackers.ts` `/:id/check` (left alone because #107 rewrites its catch), `routes/auth.ts` (two), `routes/admin.ts`, `routes/browser-box.ts`, `routes/favicon.ts`. Wrap them in `asyncRoute` (`lib/http-errors.ts`) and decide whether the process needs an `unhandledRejection` log-and-continue handler.

- [ ] **Old keys still carrying affiliate, click or subscriber ids (debt, from #115, 2026-12-15).** #115 strips those ids from new keys, and public output re-cleans every key on the way out (`publicProductKey`), so nothing leaks. But a stored `trackers.normalized_url` / `public_product_slugs.normalized_url` only re-keys on its tracker's next successful scrape, so paused, purchased or always-failing trackers keep the old key. A new tracker for the same product then gets the clean key and a second public page, and the two don't share stats or the "others tracking this" count. A one-off re-key migration like v24's would merge them; decided against for now (not worth a startup write to the production DB).

- [x] **Invite expiry with an explicit ISO date never fires (debt, found in the sign-out fix 2026-12-15).** Fixed: `/invite-info/:code` and `/register` now use `lib/utc-time.ts` `utcTimePassed`, shared with the refresh route; an unreadable expiry counts as expired. (Not admin-only, as first noted: any signed-in user can set `expires_at` through `POST /api/invites`.)
- [x] **Invite expiry input is validated and stored in one shape (2026-12-15).** `routes/invites.ts` and `routes/admin.ts` accept only an ISO date-time with "Z" or an offset (`inviteExpiryInput`) and store it as UTC without the "Z", so the JS expiry check and the SQL quota count agree, and `InvitesCard`'s `expires_at + 'Z'` label is right for new invites. Rows written through the API before this may still hold other shapes: the expiry check handles them, the label may read "Invalid Date".
- [ ] **Refresh token cleanup can run up to a day late (debt, found in review 2026-12-15).** `deleteExpiredRefreshTokens` compares `expires_at` ("...T...Z") with `datetime('now')` ("YYYY-MM-DD HH:MM:SS") as strings, so a token expiring later the same day is kept until the next day. The refresh route itself refuses expired tokens (`utcTimePassed`), so this only delays deleting rows. Fix with `datetime(expires_at) <= datetime('now')`.
- [ ] **Creating a tracker can wait on alert sends (debt, found in review 2026-12-18).** When a new tracker's previewed price already meets its target, `POST /api/trackers` records it through `checkTrackerUrl`, which awaits the alert fan-out (signals, up to 3 s of AI copy, each channel with a 30 s egress deadline). A slow webhook can hold the create close to 30 s; if the client or proxy gives up first, the user sees "Failed to create tracker" for one that exists. Adding a seller (`POST /:id/urls`) has the same wait. Fix: let `checkTrackerUrl` return once the observation is written and send alerts in the background.
- [ ] **A preview's read is stored with the create time (debt, found in review 2026-12-18).** A new tracker's first observation can be a preview read up to 10 minutes old (`scraper/preview-cache.ts`), but `price_history` and `last_checked_at` get the time it was recorded. Harmless at this TTL; fix by passing the read time through `checkTrackerUrl`'s outcome hook.

- [ ] **Persistent browser context per host (non-Shopify stores).** Every check makes a fresh, cookie-less Chromium context, so each one looks like a brand-new visitor to bot checks. A persistent context per host (kept cookies, consistent UA) may get fewer challenges. Noted with the Shopify JSON + rate-pool PR; not built.

- [ ] **TrackerCard nests an `<a>` inside its `<Link>`.** The card is a router `Link` and contains the store's external `<a>`, which React warns about in the console ("<a> cannot contain a nested <a>"; invalid HTML). Seen in a render smoke 2026-12-14; pre-existing, not fixed.

- [ ] **Block analytics and beacon hosts in page loads.** `loadPage` already aborts images, media, fonts and CSS; aborting requests to known analytics/beacon hosts would cut more third-party requests per check (and, on Shopify, more edge requests). Noted with the Shopify JSON + rate-pool PR; not built.

- [x] **Per-channel cooldowns.** ~~Current cooldown is per-`(tracker, seller)` shared across all channels.~~ **Done 2026-04-29:** cooldown gate moved into the per-channel fanout in `firePriceAlerts`, now keyed off `(tracker, seller, channel)`. Each channel has its own user-configurable duration via new settings keys `{discord,ntfy,webhook,email}_cooldown_hours` (Settings UI exposes a number input per channel; blank uses the existing 6h default; `0` means "no cooldown" — the "ntfy instant" case). Plausibility guard placement unchanged. 6 new test cases on top of the existing 8 in `cron-cooldown.test.ts`. The unused `getLastNotificationForSeller` was removed since the refactor took its only caller. Spec: `docs/superpowers/specs/2026-04-29-per-channel-cooldowns-design.md`. Plan: `docs/superpowers/plans/2026-04-29-per-channel-cooldowns.md`.

- [x] **Scheduler jitter.** ~~Same-minute firing risk at 30-50 trackers.~~ **Done 2026-04-18:** new `jitter_minutes` column on `trackers` with a fixed per-tracker random offset assigned at creation (formula: `randomInt(0, min(interval/6, 30))`). `getDueTrackerUrls` and `getDueTrackers` add jitter to `check_interval_minutes` when computing due time. Migration v5 backfilled all 22 existing trackers — confirmed spread across 15 distinct jitter values (2-29 min). 9 new tests in `jitter.test.ts`.

- [x] **CT 302 UniFi DHCP reservation** ~~MAC `BC:24:11:6D:45:11`, current IP `192.168.1.166`. Static in `pct config` but belt-and-suspenders reservation recommended.~~ **Done 2026-05-04:** UniFi DHCP reservation added.

- [x] **CT 115 ntfy UniFi DHCP reservation** ~~Current IP `192.168.1.34`.~~ **Done 2026-05-04:** UniFi DHCP reservation added.

### Priority: future / separate session

- [x] **OpenClaw integration.** ~~Discord bot skill that accepts a product link + threshold.~~ **Done 2026-04-18:** new `X-API-Key` middleware (`server/src/auth/apiKey.ts`) that runs before JWT on `/api/*`. Single shared key in env (`PRICE_TRACKER_API_KEY` + `PRICE_TRACKER_API_KEY_USER_ID`) — any matching request acts as the configured user. New `price-tracker` skill file on CT 301 tells OpenClaw's agent to `curl` the create endpoint with `{{env.X}}` template substitution. DM OpenClaw "track this: <url> for $N" → POSTs `/api/trackers` → tracker appears within ~60s with the first scraped price. Create-only by design; list/check/delete stay in web UI. Spec: `docs/superpowers/specs/2026-04-18-openclaw-discord-skill-design.md`. Plan: `docs/superpowers/plans/2026-04-18-openclaw-discord-skill.md`. [PR #7](https://github.com/andrewschultzw/price-tracker/pull/7).

- [x] **Better CAPTCHA / block detection for non-Amazon retailers.** ~~Extend bot-check detection beyond Amazon.~~ **Done 2026-04-18 (partial):** captured Walmart's PerimeterX intercept page (title `<title>Robot or human?</title>`) via the canary sweep. Added title match `^\s*robot or human\??\s*$` to `isBotCheckPage` in `browser.ts`. Fixture test at `server/src/scraper/strategies/__fixtures__/walmart-bot-check.html` plus a false-positive guard test (benign "Robot Vacuum" product page stays clean). Best Buy / Target patterns deferred — we haven't seen their intercept pages in any real scrape (no trackers yet; canary run was clean across our current URL set).

- [x] **Cross-user tracker overlap flag.** ~~"N others track this" indicator.~~ **Done 2026-04-18:** new `normalized_url` column on `trackers` (migration v6), populated at create-time + re-normalized on primary-seller scrape (resolves short links like `a.co/d/xyz` → `amazon.com/dp/...`). Two API endpoints: `GET /api/trackers/:id/overlap` (`{count, names, communityLow}`) and `GET /api/trackers/overlap-counts` (batch). Dashboard pill "Also tracked by N" on every card grid (Dashboard/Active/BelowTarget/Errors). Community card on TrackerDetail with count, opt-in names, and community low price (only when beating user's current). Settings toggle `share_display_name` (global, default off). Fetch + delivery smoke-tested in prod; migration v6 backfilled all 22 trackers. Known limitation: Amazon wishlist URLs with `colid`/`coliid` params don't match plain product URLs — can extend TRACKING_PARAMS later if it matters.

  **Design questions to resolve first:**
  - **Matching strategy.** Exact URL match is easy but misses reality — `a.co/d/xyz`, `amazon.com/dp/ABC`, and `smile.amazon.com/dp/ABC` might all be the same product. Options: (a) exact URL match only (simple, misses cases), (b) canonical URL normalization (strip query params, follow short-link redirects at add time), (c) product identity matching (extract the ASIN or SKU from known retailers and match on that — most accurate, requires per-retailer parsers).
  - **Privacy model.** Do users see *who* else tracks it, or just an anonymous count? Anonymous count is less invasive and still useful ("3 others track this"). Showing names requires opt-in. Default to anonymous count.
  - **What's shared vs what stays private.** The URL overlap is shared context — but threshold prices, notification settings, alert history, and per-user price history MUST stay private. Only the "this product is tracked by N users" fact crosses the user boundary. Consider: could share a community all-time low across matching trackers without leaking any individual's data (min across all users is anonymous aggregate).
  - **Surface.** Where does the indicator appear? Options: (a) badge on TrackerCard — passive, always visible, (b) toast on the Add Tracker flow — proactive: "Hey, 2 others already track this. Want to see the community low?", (c) TrackerDetail card section showing overlap count + optional community low, (d) all of the above.
  - **Scale concern.** The match-existing-URLs check runs on every tracker creation. At current scale (<100 total trackers) a full-table scan is fine; at higher scale might want an index on a normalized URL column. Probably not worth worrying about until 1000+ trackers.

  **Scope when we build it:**
  - New `normalized_url` column on `trackers` populated on create/update via a shared canonicalization helper (same canonical domain logic as categories, plus path normalization and query-param stripping).
  - Migration to backfill `normalized_url` for existing rows.
  - Index on `normalized_url` for fast overlap lookups.
  - New `GET /api/trackers/:id/overlap` returning `{ count: number }` — anonymous, no user info leaked.
  - Dashboard/Detail UI pill "Also tracked by N others" when count > 0.
  - Optional stretch: "community low" aggregate if users opt in.

  **Brainstorm this properly at the start of that session** — the matching strategy decision especially is non-trivial and will shape the schema.

---

## Done

### 2026-04-17 — Silent false-positive fix, scoped fallbacks

- [x] **Amazon / Newegg silent false-positive trackers.** Two trackers were firing below-threshold alerts on wrong prices: JetKVM at $35.99 (a sponsored Amazon accessory when the real product was "Currently unavailable") and WD Red Plus 10TB at cycling $10/$249/$389 (random Newegg sponsored-carousel hard drives when JSON-LD extraction missed). Root cause: the `.a-offscreen` (Amazon) and `.price-current` / generic regex (Newegg) fallbacks were unscoped and picked up carousel prices when the main buy box couldn't be located. Fix: new `sliceBalancedDiv` helper with nested-div depth counting, scope Amazon fallback to `#apex_desktop` / `#corePrice*`, scope Newegg to `<div class="product-price">`, and short-circuit with a non-retryable `ScrapeError` when Amazon reports "Currently unavailable". Real-HTML fixture tests lock down the $35.99 / $10 / $249 / $389 values as never returned. Bad history deleted (41 Newegg, 8 JetKVM rows) and both URLs reseeded. [PR #1](https://github.com/andrewschultzw/price-tracker/pull/1).

### 2026-04-09 — Celebrations, ntfy hosting, scrape fixes

- [x] **Self-hosted ntfy on CT 115.** Debian 12, 1 vCPU / 512MB / 4GB. ntfy 2.14.0 from official Debian repo. `auth-default-access: deny-all` — every user needs an account and explicit ACL grant. Web push with auto-generated VAPID keys. Reachable at `https://ntfy.schultzsolutions.tech` via Cloudflare Tunnel + NPM (proxy_host #13 with websocket upgrade + 3600s read timeout for long-poll /subscribe). Admin user `andrew`, price-tracker access token generated. Full onboarding walkthrough published as [docs/services/ntfy-add-friend](https://docs.schultzsolutions.tech/docs/services/ntfy-add-friend/) on the Jekyll docs site.

- [x] **Price Tracker ntfy auth token support.** New optional `ntfy_token` setting (encrypted at rest alongside `ntfy_url`). Backend sends `Authorization: Bearer <token>` when present. Settings page has a password-style token input under the ntfy URL field. Works with both public ntfy.sh (no token) and self-hosted deny-all (token required).

- [x] **Clickable Potential Savings stat card with tier celebrations.** 6 tiers ($1-10, $10-25, $25-50, $50-100, $100-250, $250+) each with 5 rotating sayings and progressively more ridiculous visual effects via `canvas-confetti`. Strict superset escalation — tier 6 plays everything from tiers 1-5 plus a massive cannon, gold border pulse, screen shake, backdrop blur. Respects `prefers-reduced-motion`. 29 new tier tests. Hold duration 7s (tiers 1-5) / 9s (tier 6).

- [x] **Amazon split-price bug fixed.** `css-patterns` strategy was matching `.a-price-whole` and returning the dollar portion only (e.g. `$53` instead of `$53.99`). Added dedicated `AMAZON_OFFSCREEN_RE` that matches `<span class="a-offscreen">` for Amazon's accessibility full-price span (always contains the complete price text). Removed `.a-price-whole` and the broken compound selector `.a-price .a-offscreen` from COMMON_SELECTORS. Also fixed the class-name boundary regex to require real whitespace/quote boundaries so `.price` stops falsely matching `price-characteristic`. 13 new tests.

- [x] **Bot-check retry for transient Amazon intercepts.** New `isBotCheckPage()` helper in `browser.ts` detects Amazon's `/errors/validateCaptcha` and `/ap/cvf/request` redirects, "Robot Check" title, known intercept phrases, and suspiciously small HTML from known retailer domains. Throws retryable `ScrapeError` so the existing retry loop takes another attempt with a rotated user agent.

- [x] **Manual-check cooldown bypass + info-level cooldown logging.** Clicking "Check Now" or "Check All Now" or adding a new seller URL now bypasses the per-seller cooldown — those are explicit user requests, not scheduler ticks. Cooldown-suppressed alerts log at `info` level (was `debug`) with tracker name, seller URL, last sent timestamp, and minutes until ready.

- [x] **Global git identity set.** Commits now authored as `andrewschultzw <andrewschultzw@users.noreply.github.com>` instead of `root`.

- [x] **Proxmox snapshot taken** after confirmed working state.

### 2026-04-08 — Multi-seller, test scaffolding, security hardening

- [x] **Multi-seller tracker support.** New `tracker_urls` table with per-seller state (`last_price`, `last_checked_at`, `last_error`, `consecutive_failures`, `status`, `position`). Migration v4 backfilled 20 existing trackers into primary seller rows and attributed 845 historical price_history rows + 1 notification. Scheduler walks per-seller rows, aggregates back to the tracker via `refreshTrackerAggregates()`. Per-`(tracker, seller)` cooldown — Amazon dropping doesn't silence a later Newegg drop. Dashboard card shows lowest across sellers with "lowest @ host" indicator and "N sellers" badge. TrackerDetail has a full Sellers section with add/remove controls. API: `GET/POST/DELETE /trackers/:id/urls`. CSV export gains `seller_url` column.

- [x] **Dashboard virtual category pages.**
  - `/below-target` — clickable Below Target stat card opens a live deals view sorted by biggest savings first. Header shows total potential savings.
  - `/errors` — clickable Errors stat card opens a view of every errored tracker (uses shared `isErrored()` helper). "Check All Now" button fans out `POST /trackers/:id/check` in parallel via `Promise.allSettled`.

- [x] **Notification history view.** New `/notifications` page with colour-coded channel badges (discord blue, ntfy green, webhook orange, unknown grey). Migration v2 added nullable `channel` column; `cron.ts` records one notification row per successful channel. TrackerDetail has a "Recent Alerts" card scoped to that tracker.

- [x] **CSV/JSON export of price history.** `GET /api/trackers/:id/export?format={csv|json}` with RFC 4180 CSV, `seller_url` column, filename slug from tracker name. Export buttons on TrackerDetail. 15 util tests.

- [x] **Lowest-ever price indicator.** `/api/trackers/stats` returns per-tracker sparkline + all-time low with timestamp. TrackerCard shows "Low: $X" plus "at low" pill when current matches historical minimum. TrackerDetail has an "All-Time Low" stat tile (not range-scoped).

- [x] **Admin users page — tracker count column.** `getAllUsersForAdmin()` joins users and trackers with LEFT JOIN + COUNT so users with zero trackers still appear. Right-aligned column with `tabular-nums` for aligned digits.

- [x] **Scrape retry/backoff.** New `scraper/retry.ts` with `withRetry()` + `ScrapeError`. Default: 2 retries, 1s → 3s exponential backoff. Retries transient failures (network errors, timeouts, 5xx, unknown error types) and fails fast on deterministic ones (4xx). Configurable via `SCRAPE_MAX_RETRIES` and `SCRAPE_RETRY_BASE_MS` env. 11 tests.

- [x] **Webhook URLs encrypted at rest.** AES-256-GCM authenticated encryption via `crypto/settings-crypto.ts`. Per-value random IV, `v1:` prefix for future rotation. Key from `SETTINGS_ENCRYPTION_KEY` env (fail-fast in production). Migration v3 encrypted existing rows in place. Transparent to callers via `getSetting`/`setSetting`. 19 tests covering round-trip, GCM tamper detection, key derivation, cross-instance isolation.

- [x] **Favicon privacy leak fixed.** Public `GET /api/favicon?domain=...` route proxies DuckDuckGo's icons service with 24h in-memory cache and 10min negative cache. Strict hostname validation (rejects IPv4 literals, protocol prefixes, paths, CRLF injection) as SSRF guards. 25 validator tests.

- [x] **Test scaffolding set up.** vitest in both workspaces, wired into `rebuild.sh` so failing tests block deploys. Initial suites: `parsePrice`, `jsonld` strategy, Discord notification payload shape, `canonicalDomain`, `buildDashboardLayout` (extracted to pure module from Dashboard.tsx during this refactor).

- [x] **ntfy + generic webhook notification channels** (before self-hosting — this was the initial multi-channel rollout). Three channels available; real error messages surface in the Settings UI instead of silent "Failed".

- [x] **Domain alias grouping.** Short-links and regional variants roll up to a canonical brand key (a.co, amzn.to, amazon.co.uk → amazon.com). Category collapse at >10 trackers per domain.

- [x] **Mobile UX pass.** Hamburger menu below md breakpoint, responsive TrackerDetail action row, responsive Settings card padding, Notifications page mobile fix.

### Pre-review (initial build phases)

- [x] Phase 1: Project scaffold, Express server, SQLite schema, CRUD routes
- [x] Phase 2: Playwright browser pool, 6 extraction strategies, price parser
- [x] Phase 3: Scheduler (node-cron + p-queue), Discord webhook notifications
- [x] Phase 4: React + Vite + Tailwind frontend (Dashboard, Add, Detail, Settings)
- [x] Phase 5: CT 302 deploy, systemd service, NPM proxy, SSH key
- [x] UI polish: stat cards, sparklines, favicon, retailer logos, page titles
- [x] DB persistence: `deploy.sh` excludes `data/`, `rebuild.sh` backs up DB before changes
- [x] GitHub repo pushed (private)
