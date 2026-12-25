import { getDb } from './connection.js';
import { runMigrations } from './migrations.js';

export function initializeSchema(): void {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS trackers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      -- "Primary" URL — mirrors the position=0 row of tracker_urls. Kept on
      -- the trackers row so existing frontend code that reads tracker.url
      -- (category grouping, canonical domain) keeps working unchanged.
      url TEXT NOT NULL,
      -- Canonical key used for cross-user overlap matching. Populated by
      -- normalizeTrackerUrl() at create/scrape time. Nullable for legacy
      -- rows or URLs that fail to normalize; nulls are excluded from
      -- overlap queries.
      normalized_url TEXT,
      threshold_price REAL,
      check_interval_minutes INTEGER NOT NULL DEFAULT 360,
      -- Fixed per-tracker random offset added to check_interval_minutes when
      -- deciding if a seller is due. Prevents ~30-50 trackers with identical
      -- intervals from all firing in the same minute and tripping retailer
      -- rate limits. Populated at creation (see queries.ts#createTracker);
      -- never mutated afterward so "check every N min" stays stable per tracker.
      jitter_minutes INTEGER NOT NULL DEFAULT 0,
      css_selector TEXT,
      -- last_price / last_checked_at / last_error / status / consecutive_failures
      -- are aggregates of the per-seller rows in tracker_urls, updated by the
      -- scheduler after each scrape. last_price = min across sellers so the
      -- dashboard card shows the best available price.
      last_price REAL,
      last_checked_at TEXT,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'error', 'blocked', 'purchased')),
      -- Buy-arm feature (migration v19). buy_armed=1 enables autonomous
      -- purchasing when the price hits threshold. buy_quantity controls how
      -- many units to attempt to purchase.
      buy_armed INTEGER NOT NULL DEFAULT 0 CHECK(buy_armed IN (0,1)),
      buy_quantity INTEGER NOT NULL DEFAULT 1 CHECK(buy_quantity >= 1),
      -- Record-low alert mode (migration v20, deal-intelligence phase 1).
      low_alert_mode TEXT NOT NULL DEFAULT 'all' CHECK(low_alert_mode IN ('all','record_only','off')),
      -- Which stores' prices count (migration v48; db/counting.ts): 0 = only
      -- those labelled new, 1 = refurbished, open-box and warehouse too. No
      -- DEFAULT: an older build's INSERTs leave it NULL, and the next start
      -- of this one fills it in.
      count_all_conditions INTEGER CHECK(count_all_conditions IN (0,1)),
      -- Two more alert rules (migration v50; alerts/rules.ts): tell the owner
      -- at this many percent below the usual price, and at any drop. NULL
      -- (or 0) = off. rule_state: what they go by between two checks
      -- (db/alert-rules.ts).
      below_usual_pct INTEGER,
      any_drop INTEGER CHECK(any_drop IN (0,1)),
      rule_state TEXT,
      -- app_key_id, the mark of a private item, comes with migration v53.
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    -- Per-seller rows. Each tracker has >= 1 tracker_urls row. position=0 is
    -- the primary (drives trackers.url and category grouping).
    CREATE TABLE IF NOT EXISTS tracker_urls (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      url TEXT NOT NULL,
      position INTEGER NOT NULL DEFAULT 0,
      last_price REAL,
      last_checked_at TEXT,
      last_error TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      -- 'dormant' (migration v23): failed repeatedly or the listing is gone;
      -- retried on a 1/3/7-day backoff (dormant_step, next_retry_at) instead
      -- of every interval. 'paused' is the legacy auto-pause; v23 moved those
      -- rows to 'dormant' and nothing writes it any more.
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'error', 'blocked', 'dormant')),
      dormant_step INTEGER NOT NULL DEFAULT 0,
      next_retry_at TEXT,
      -- Why the last check failed (migration v23). NULL after a success.
      failure_kind TEXT CHECK(failure_kind IN ('listing_gone','captcha','blocked','no_price','timeout','network','not_allowed','internal')),
      -- AI price-extraction fallback: calls made on ai_fallback_day (UTC
      -- YYYY-MM-DD), for the per-seller daily cap (migration v23).
      ai_fallback_day TEXT,
      ai_fallback_count INTEGER NOT NULL DEFAULT 0,
      -- Plausibility guard state. Non-NULL means a previous scrape produced
      -- a suspiciously low price that's below the alert threshold; the next
      -- successful scrape for this seller acts as the confirmation read. See
      -- docs/superpowers/specs/2026-04-27-plausibility-guard-design.md.
      pending_confirmation_price REAL,
      pending_confirmation_at TEXT,
      -- Listing condition (migration v14). 'new' is the default; other
      -- values let alerts disambiguate "Amazon Warehouse $239" vs "$279 new".
      -- Availability state (migration v21, back-in-stock phase 4). Positive
      -- signals only — scrape failures never touch this; 'unknown' until a
      -- page provides evidence. Transition out_of_stock -> in_stock fires the
      -- back_in_stock alert.
      availability TEXT NOT NULL DEFAULT 'unknown' CHECK(availability IN ('unknown','in_stock','out_of_stock')),
      availability_changed_at TEXT,
      condition TEXT NOT NULL DEFAULT 'new'
        CHECK(condition IN ('new', 'warehouse', 'refurb', 'open_box')),
      -- The price the user had already seen when this store started to count
      -- (migration v48; db/condition-changes.ts). NULL = alert as usual.
      quiet_price REAL,
      -- Which path checks this seller (migration v26): the server's own
      -- Chromium, or the patient browser box (scheduler/browser-box.ts).
      fetch_via TEXT NOT NULL DEFAULT 'server' CHECK(fetch_via IN ('server','browser_box')),
      -- The product key of the page last_price was read on (migration v37):
      -- the normalized final URL of the loaded page, never anything the page
      -- says about itself. Public prices count a seller's current price only
      -- on the page for this key. '' = read on no page a public surface
      -- counts (scheduler/cron.ts); NULL = not keyed yet (the start-up fill).
      page_key TEXT,
      -- The extraction strategy that read last_price (migration v38), as
      -- price_history.source. Public prices count only some
      -- (lib/public-sources.ts).
      last_source TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_tracker_urls_tracker_id ON tracker_urls(tracker_id);
    -- idx_trackers_normalized_url is created by migration v6, NOT here.
    -- On existing DBs the normalized_url column doesn't exist until the
    -- migration runs, and CREATE INDEX against a missing column throws
    -- during schema init — before migrations get a chance to ALTER.

    CREATE TABLE IF NOT EXISTS price_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      -- Nullable for historical rows from before multi-URL. New rows always
      -- populate it so per-seller charts work going forward.
      tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL,
      price REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      -- Extraction strategy that produced the reading (migration v23);
      -- 'ai_fallback' marks a price read by the model.
      source TEXT,
      -- The product key of the page this price was read on (migration v37),
      -- stamped when it is written. Public history counts it only there.
      page_key TEXT,
      scraped_at TEXT NOT NULL DEFAULT (datetime('now')),
      -- Which key rule wrote page_key (migration v39; KEY_RULE in
      -- queries.ts): 2 = this build's (regional stores keyed apart), 1 = an
      -- older build's row the start-up pass has checked, NULL = an older
      -- build's row not checked yet. No DEFAULT: an older build's INSERTs
      -- don't name the column and must leave it NULL.
      key_rule INTEGER,
      -- The label of a store that was removed, written when it is removed
      -- (migration v48). NULL while the store exists: its own label counts.
      condition TEXT,
      -- The link it was read on, when its store's link was changed since
      -- (migration v49, which also makes the index). tracker_url_id is NULL
      -- then.
      replaced_link INTEGER REFERENCES replaced_links(id) ON DELETE SET NULL
    );

    -- Links that were changed for another (migration v49; db/link-change.ts).
    -- The addresses are the item owner's: no other view shows them.
    CREATE TABLE IF NOT EXISTS replaced_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      -- The address, page and label its store had.
      url TEXT NOT NULL,
      page_key TEXT,
      condition TEXT NOT NULL,
      -- The store that has its place now: what was read on this link counts
      -- (db/counting.ts). Removing that store removes the line, and the
      -- readings are a removed store's. NULL: its owner went back to an
      -- earlier link, so this one was a mistake and never counts.
      store_id INTEGER REFERENCES tracker_urls(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_price_history_tracker_id ON price_history(tracker_id);
    CREATE INDEX IF NOT EXISTS idx_price_history_scraped_at ON price_history(scraped_at);
    -- idx_price_history_tracker_url_id lives in migration v4 because
    -- pre-existing DBs won't have the column at this point.

    CREATE TABLE IF NOT EXISTS notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL,
      price REAL NOT NULL,
      -- NOT NULL predates record-low alerts: a low_* alert on a tracker with
      -- no threshold stores 0 here; alert_type carries the meaning.
      threshold_price REAL NOT NULL,
      -- Alert class (migration v20). 'back_in_stock'/'digest' reserved for
      -- deal-intelligence roadmap phases 3/4.
      alert_type TEXT NOT NULL DEFAULT 'threshold'
        CHECK(alert_type IN ('threshold','low_30d','low_90d','low_all_time','back_in_stock','digest')),
      sent_at TEXT NOT NULL DEFAULT (datetime('now')),
      -- Read-state (migration v22). NULL = unread; the badge counts these.
      -- Set in bulk by POST /api/notifications/mark-read.
      read_at TEXT,
      -- The product key of the page the alert's price was read on (migration
      -- v37), stamped when it is written. Deals lists it only on that page.
      page_key TEXT,
      -- The extraction strategy that read the alert's price (migration v38),
      -- as price_history.source. Deals lists only some
      -- (lib/public-sources.ts).
      source TEXT,
      -- As price_history.key_rule (migration v39).
      key_rule INTEGER,
      -- The store's label when the alert was sent (migration v48). NULL on an
      -- older alert: the store's label now is shown, if it still exists.
      condition TEXT,
      -- The newer rules the alert was sent for (migration v50), as JSON:
      -- {"rules": ["below_usual", "any_drop"], "reason": why in words,
      -- "only": 1 when there was no other reason (a target, a record low, a
      -- restock), else 0}. NULL: not for these. One column on purpose: with
      -- three, SQLite takes the rows for so wide that it stops using
      -- idx_notifications_key_unchecked (migration v39).
      newer_rules TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_notifications_tracker_id ON notifications(tracker_id);
    -- idx_notifications_tracker_url_id lives in migration v4 for the same
    -- reason as idx_price_history_tracker_url_id above.

    -- Purchase log. Many-to-one with trackers; tracker_url_id is nullable so
    -- a deleted seller (ON DELETE SET NULL) doesn't lose the purchase record.
    -- first_price snapshots the earliest observed price so savings are stable
    -- even if price_history is pruned later. Money columns are REAL to match
    -- existing price_history.price storage.
    CREATE TABLE IF NOT EXISTS purchases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL,
      purchase_price REAL NOT NULL CHECK(purchase_price >= 0),
      quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity >= 1),
      first_price REAL NOT NULL,
      purchased_at TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE INDEX IF NOT EXISTS idx_purchases_tracker_id ON purchases(tracker_id);
    CREATE INDEX IF NOT EXISTS idx_purchases_purchased_at ON purchases(purchased_at);

    -- Buy-arm purchase intents (migration v19). One row per arm event;
    -- tracks the lifecycle from 'armed' through approval, execution, and
    -- resolution. token is a short-lived secret used by the confirmation
    -- webhook so only the intended action can trigger a purchase.
    CREATE TABLE IF NOT EXISTS purchase_intents (
      id               INTEGER PRIMARY KEY AUTOINCREMENT,
      tracker_id       INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
      tracker_url_id   INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL,
      asin             TEXT NOT NULL,
      price_at_arm     REAL NOT NULL CHECK(price_at_arm >= 0),
      threshold_at_arm REAL NOT NULL CHECK(threshold_at_arm >= 0),
      quantity         INTEGER NOT NULL DEFAULT 1 CHECK(quantity >= 1),
      token            TEXT NOT NULL UNIQUE,
      status           TEXT NOT NULL DEFAULT 'armed'
                         CHECK(status IN ('armed','approved','purchased','not_completed','expired','canceled')),
      purchase_id      INTEGER REFERENCES purchases(id) ON DELETE SET NULL,
      created_at       TEXT NOT NULL DEFAULT (datetime('now')),
      approved_at      TEXT,
      resolved_at      TEXT,
      expires_at       TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_purchase_intents_tracker_id ON purchase_intents(tracker_id);
    CREATE INDEX IF NOT EXISTS idx_purchase_intents_status ON purchase_intents(status);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  runMigrations();

  // When this database first ran a build that reads the offer matching a
  // store's condition. Readings from before it may be another offer's
  // (lastReadBeforeConditions). Set once, never moved.
  db.exec(`
    INSERT INTO settings (user_id, key, value)
    SELECT NULL, 'offer_condition_since', datetime('now')
    WHERE NOT EXISTS (SELECT 1 FROM settings WHERE user_id IS NULL AND key = 'offer_condition_since')
  `);
}
