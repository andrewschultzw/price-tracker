import { getDb } from './connection.js';
import { logger } from '../logger.js';
import { encrypt, isEncrypted, slugRedirectKey, SLUG_REDIRECT_KEY_PREFIX } from '../crypto/settings-crypto.js';
import { normalizeTrackerUrl, normalizeAmazonUrl, publicProductKey, isShortLinkUrl, legacyTrackerKey, regionalStore } from '../lib/normalize-url.js';
import { amazonStorefront } from '../lib/affiliate.js';
import { buildSlug } from '../lib/build-slug.js';
import { untitledSlug } from '../lib/public-name.js';
import { createSlugForUrl, KEY_RULE, movePagesToKey } from './queries.js';
import { fillSessionIds } from './user-queries.js';
import { settleConditionCounting } from './counting.js';
import { publicItemSql, takePagesOffPrivateItems } from './private-items.js';

interface Migration {
  version: number;
  description: string;
  up: () => void;
}

const migrations: Migration[] = [
  {
    version: 1,
    description: 'Add user accounts, invite codes, refresh tokens',
    up: () => {
      const db = getDb();

      db.exec(`
        CREATE TABLE IF NOT EXISTS users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          email TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          display_name TEXT NOT NULL,
          role TEXT NOT NULL DEFAULT 'user' CHECK(role IN ('admin', 'user')),
          is_active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS invite_codes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT UNIQUE NOT NULL,
          created_by INTEGER REFERENCES users(id),
          used_by INTEGER REFERENCES users(id),
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_invite_codes_created_by ON invite_codes(created_by);
        CREATE INDEX IF NOT EXISTS idx_invite_codes_used_by ON invite_codes(used_by);

        CREATE TABLE IF NOT EXISTS refresh_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          token_hash TEXT UNIQUE NOT NULL,
          expires_at TEXT NOT NULL,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_refresh_tokens_user_id ON refresh_tokens(user_id);
        CREATE INDEX IF NOT EXISTS idx_refresh_tokens_expires_at ON refresh_tokens(expires_at);
      `);

      // Add user_id to trackers (nullable for migration)
      const trackerCols = db.prepare("PRAGMA table_info(trackers)").all() as { name: string }[];
      if (!trackerCols.some(c => c.name === 'user_id')) {
        db.exec('ALTER TABLE trackers ADD COLUMN user_id INTEGER REFERENCES users(id) ON DELETE CASCADE');
        db.exec('CREATE INDEX IF NOT EXISTS idx_trackers_user_id ON trackers(user_id)');
      }

      // Recreate settings table with composite PK (user_id, key)
      const settingsCols = db.prepare("PRAGMA table_info(settings)").all() as { name: string }[];
      if (!settingsCols.some(c => c.name === 'user_id')) {
        db.exec(`
          CREATE TABLE settings_new (
            user_id INTEGER,
            key TEXT NOT NULL,
            value TEXT NOT NULL,
            PRIMARY KEY (user_id, key)
          );
          INSERT INTO settings_new (user_id, key, value)
            SELECT NULL, key, value FROM settings;
          DROP TABLE settings;
          ALTER TABLE settings_new RENAME TO settings;
        `);
      }
    },
  },
  {
    version: 2,
    description: 'Record notification channel per alert',
    up: () => {
      const db = getDb();
      const cols = db.prepare("PRAGMA table_info(notifications)").all() as { name: string }[];
      if (!cols.some(c => c.name === 'channel')) {
        // Nullable so pre-migration rows (which don't know which channel fired)
        // just show as "unknown" in the UI.
        db.prepare('ALTER TABLE notifications ADD COLUMN channel TEXT').run();
      }
      db.prepare('CREATE INDEX IF NOT EXISTS idx_notifications_sent_at ON notifications(sent_at)').run();
    },
  },
  {
    version: 4,
    description: 'Multi-seller support: tracker_urls table + backfill existing trackers',
    up: () => {
      const db = getDb();

      // Create tracker_urls if it doesn't already exist (schema.ts creates
      // it for fresh installs; migration is for pre-existing DBs).
      db.prepare(`
        CREATE TABLE IF NOT EXISTS tracker_urls (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
          url TEXT NOT NULL,
          position INTEGER NOT NULL DEFAULT 0,
          last_price REAL,
          last_checked_at TEXT,
          last_error TEXT,
          consecutive_failures INTEGER NOT NULL DEFAULT 0,
          status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'paused', 'error')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        )
      `).run();
      db.prepare('CREATE INDEX IF NOT EXISTS idx_tracker_urls_tracker_id ON tracker_urls(tracker_id)').run();

      // Add nullable foreign keys to the child tables if missing.
      const phCols = db.prepare("PRAGMA table_info(price_history)").all() as { name: string }[];
      if (!phCols.some(c => c.name === 'tracker_url_id')) {
        db.prepare('ALTER TABLE price_history ADD COLUMN tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL').run();
        db.prepare('CREATE INDEX IF NOT EXISTS idx_price_history_tracker_url_id ON price_history(tracker_url_id)').run();
      }

      const nCols = db.prepare("PRAGMA table_info(notifications)").all() as { name: string }[];
      if (!nCols.some(c => c.name === 'tracker_url_id')) {
        db.prepare('ALTER TABLE notifications ADD COLUMN tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL').run();
        db.prepare('CREATE INDEX IF NOT EXISTS idx_notifications_tracker_url_id ON notifications(tracker_url_id)').run();
      }

      // Backfill: for each existing tracker that doesn't already have a
      // tracker_urls row, create a primary (position=0) row copying the
      // per-seller state that used to live on the trackers row itself.
      const trackersNeedingBackfill = db.prepare(`
        SELECT t.id, t.url, t.last_price, t.last_checked_at, t.last_error,
               t.consecutive_failures, t.status, t.created_at, t.updated_at
        FROM trackers t
        LEFT JOIN tracker_urls tu ON tu.tracker_id = t.id AND tu.position = 0
        WHERE tu.id IS NULL
      `).all() as Array<{
        id: number; url: string; last_price: number | null; last_checked_at: string | null;
        last_error: string | null; consecutive_failures: number; status: string;
        created_at: string; updated_at: string;
      }>;

      const insertTu = db.prepare(`
        INSERT INTO tracker_urls (
          tracker_id, url, position, last_price, last_checked_at, last_error,
          consecutive_failures, status, created_at, updated_at
        ) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const t of trackersNeedingBackfill) {
        insertTu.run(
          t.id, t.url, t.last_price, t.last_checked_at, t.last_error,
          t.consecutive_failures, t.status, t.created_at, t.updated_at,
        );
      }
      logger.info({ count: trackersNeedingBackfill.length }, 'Backfilled tracker_urls primary rows');

      // Point existing price_history and notifications rows at the primary
      // tracker_url for their tracker. Only touches rows where
      // tracker_url_id is still NULL (idempotent).
      const phBackfill = db.prepare(`
        UPDATE price_history
        SET tracker_url_id = (
          SELECT id FROM tracker_urls
          WHERE tracker_urls.tracker_id = price_history.tracker_id AND position = 0
        )
        WHERE tracker_url_id IS NULL
      `).run();
      const nBackfill = db.prepare(`
        UPDATE notifications
        SET tracker_url_id = (
          SELECT id FROM tracker_urls
          WHERE tracker_urls.tracker_id = notifications.tracker_id AND position = 0
        )
        WHERE tracker_url_id IS NULL
      `).run();
      logger.info(
        { priceHistoryRows: phBackfill.changes, notificationRows: nBackfill.changes },
        'Backfilled tracker_url_id on child tables',
      );
    },
  },
  {
    version: 3,
    description: 'Encrypt sensitive settings (webhook URLs) at rest',
    up: () => {
      // initSettingsCrypto() must have been called before runMigrations()
      // (see server/src/index.ts startup order).
      const db = getDb();
      const ENCRYPTED_KEYS = ['discord_webhook_url', 'ntfy_url', 'generic_webhook_url'];

      const rows = db.prepare(
        `SELECT rowid, user_id, key, value FROM settings WHERE key IN (${ENCRYPTED_KEYS.map(() => '?').join(',')})`,
      ).all(...ENCRYPTED_KEYS) as { rowid: number; user_id: number | null; key: string; value: string }[];

      const update = db.prepare('UPDATE settings SET value = ? WHERE rowid = ?');
      let encryptedCount = 0;
      for (const row of rows) {
        if (!row.value) continue;              // skip empty
        if (isEncrypted(row.value)) continue;  // already encrypted — idempotent re-run
        const ciphertext = encrypt(row.value);
        update.run(ciphertext, row.rowid);
        encryptedCount++;
      }
      logger.info({ encryptedCount }, 'Encrypted existing webhook settings rows');
    },
  },
  {
    version: 5,
    description: 'Add jitter_minutes to trackers to spread scheduled checks',
    up: () => {
      const db = getDb();
      const cols = db.prepare("PRAGMA table_info(trackers)").all() as { name: string }[];
      if (!cols.some(c => c.name === 'jitter_minutes')) {
        db.prepare('ALTER TABLE trackers ADD COLUMN jitter_minutes INTEGER NOT NULL DEFAULT 0').run();
      }
      // Backfill: give every existing tracker a per-tracker offset so a DB
      // imported mid-flight also gets spread. Formula matches createTracker
      // in queries.ts — keep these in sync.
      const rows = db.prepare('SELECT id, check_interval_minutes FROM trackers WHERE jitter_minutes = 0').all() as { id: number; check_interval_minutes: number }[];
      const update = db.prepare('UPDATE trackers SET jitter_minutes = ? WHERE id = ?');
      for (const r of rows) {
        const cap = Math.min(Math.floor(r.check_interval_minutes / 6), 30);
        const jitter = cap > 0 ? Math.floor(Math.random() * (cap + 1)) : 0;
        update.run(jitter, r.id);
      }
      logger.info({ backfilled: rows.length }, 'Backfilled jitter_minutes for existing trackers');
    },
  },
  {
    version: 6,
    description: 'Add normalized_url to trackers for cross-user overlap matching',
    up: () => {
      const db = getDb();
      const cols = db.prepare("PRAGMA table_info(trackers)").all() as { name: string }[];
      if (!cols.some(c => c.name === 'normalized_url')) {
        db.prepare('ALTER TABLE trackers ADD COLUMN normalized_url TEXT').run();
      }
      db.prepare('CREATE INDEX IF NOT EXISTS idx_trackers_normalized_url ON trackers(normalized_url)').run();

      // Backfill every existing tracker. Migration-time normalization uses
      // the stored url — short-link trackers won't resolve until their
      // next successful scrape (see scheduler/cron.ts).
      const rows = db.prepare('SELECT id, url FROM trackers WHERE normalized_url IS NULL').all() as { id: number; url: string }[];
      const update = db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?');
      for (const r of rows) {
        update.run(normalizeTrackerUrl(r.url), r.id);
      }
      logger.info({ backfilled: rows.length }, 'Backfilled normalized_url for existing trackers');
    },
  },
  {
    version: 7,
    description: 'Add pending_confirmation_* columns to tracker_urls for plausibility guard',
    up: () => {
      const db = getDb();
      const cols = db.prepare("PRAGMA table_info(tracker_urls)").all() as { name: string }[];
      if (!cols.some(c => c.name === 'pending_confirmation_price')) {
        db.prepare('ALTER TABLE tracker_urls ADD COLUMN pending_confirmation_price REAL').run();
      }
      if (!cols.some(c => c.name === 'pending_confirmation_at')) {
        db.prepare('ALTER TABLE tracker_urls ADD COLUMN pending_confirmation_at TEXT').run();
      }
      // No backfill needed — NULL is the correct default for "no confirmation in flight."
      db.prepare(
        'CREATE INDEX IF NOT EXISTS idx_tracker_urls_pending_confirmation_at ON tracker_urls(pending_confirmation_at) WHERE pending_confirmation_at IS NOT NULL'
      ).run();
    },
  },
  {
    version: 8,
    description: 'Add AI Buyer\'s Assistant columns to trackers',
    up: () => {
      const db = getDb();
      const cols = db.prepare("PRAGMA table_info(trackers)").all() as { name: string }[];
      const colNames = new Set(cols.map(c => c.name));

      const additions: Array<[string, string]> = [
        ['ai_verdict_tier', 'TEXT'],
        ['ai_verdict_reason', 'TEXT'],
        ['ai_verdict_reason_key', 'TEXT'],
        ['ai_verdict_updated_at', 'INTEGER'],
        ['ai_summary', 'TEXT'],
        ['ai_summary_updated_at', 'INTEGER'],
        ['ai_signals_json', 'TEXT'],
        ['ai_failure_count', 'INTEGER NOT NULL DEFAULT 0'],
      ];

      for (const [name, type] of additions) {
        if (!colNames.has(name)) {
          db.prepare(`ALTER TABLE trackers ADD COLUMN ${name} ${type}`).run();
        }
      }
    },
  },
  {
    version: 9,
    description: "Bundle Tracker — projects, project_trackers, project_notifications",
    up: () => {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS projects (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          target_total REAL NOT NULL,
          status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'archived')),
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_projects_user_id ON projects(user_id);
        CREATE INDEX IF NOT EXISTS idx_projects_user_status ON projects(user_id, status);

        CREATE TABLE IF NOT EXISTS project_trackers (
          project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
          per_item_ceiling REAL,
          position INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (project_id, tracker_id)
        );
        CREATE INDEX IF NOT EXISTS idx_project_trackers_tracker_id ON project_trackers(tracker_id);

        CREATE TABLE IF NOT EXISTS project_notifications (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          channel TEXT NOT NULL CHECK (channel IN ('discord', 'ntfy', 'webhook', 'email')),
          basket_total REAL NOT NULL,
          target_total REAL NOT NULL,
          ai_commentary TEXT,
          sent_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE INDEX IF NOT EXISTS idx_project_notifications_project_channel
          ON project_notifications(project_id, channel, sent_at DESC);
      `);
    },
  },
  {
    version: 10,
    description: "PWA Web Push — web_push_subscriptions table",
    up: () => {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS web_push_subscriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          endpoint TEXT NOT NULL UNIQUE,
          p256dh_key TEXT NOT NULL,
          auth_key TEXT NOT NULL,
          device_label TEXT,
          user_agent TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          last_used_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_web_push_subscriptions_user_id
          ON web_push_subscriptions(user_id);
      `);
    },
  },
  {
    version: 11,
    description: "Add web_push to project_notifications channel CHECK constraint",
    up: () => {
      const db = getDb();
      db.exec(`
        -- SQLite doesn't support ALTER CONSTRAINT, so recreate the table with
        -- the updated CHECK constraint that includes 'web_push'.
        CREATE TABLE IF NOT EXISTS project_notifications_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
          channel TEXT NOT NULL CHECK (channel IN ('discord', 'ntfy', 'webhook', 'email', 'web_push')),
          basket_total REAL NOT NULL,
          target_total REAL NOT NULL,
          ai_commentary TEXT,
          sent_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        -- Copy existing data
        INSERT INTO project_notifications_new
          SELECT id, project_id, channel, basket_total, target_total, ai_commentary, sent_at
          FROM project_notifications;

        -- Drop old table and rename
        DROP TABLE project_notifications;
        ALTER TABLE project_notifications_new RENAME TO project_notifications;

        -- Recreate the index
        CREATE INDEX IF NOT EXISTS idx_project_notifications_project_channel
          ON project_notifications(project_id, channel, sent_at DESC);
      `);
    },
  },
  {
    version: 12,
    description: 'Per-user API tokens for the browser extension',
    up: () => {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS user_api_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          name TEXT NOT NULL,
          token_hash TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          last_used_at INTEGER,
          revoked_at INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_user_api_tokens_user ON user_api_tokens(user_id);
      `);
    },
  },
  {
    version: 13,
    description: 'Public product slug mapping for anonymous /p/<slug> pages',
    up: () => {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS public_product_slugs (
          slug TEXT PRIMARY KEY,
          normalized_url TEXT NOT NULL UNIQUE,
          display_name TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_public_product_slugs_normalized_url
          ON public_product_slugs(normalized_url);
      `);

      // Backfill: pick the most-recently-created tracker's name per distinct
      // normalized_url. The window function picks rn=1 = newest tracker.
      // Skip rows where normalized_url is NULL (we can't slug those).
      const rows = db.prepare(`
        SELECT normalized_url, name FROM (
          SELECT normalized_url, name,
            ROW_NUMBER() OVER (PARTITION BY normalized_url ORDER BY created_at DESC, id DESC) AS rn
          FROM trackers
          WHERE normalized_url IS NOT NULL
        ) WHERE rn = 1
      `).all() as Array<{ normalized_url: string; name: string }>;

      const insert = db.prepare(`
        INSERT OR IGNORE INTO public_product_slugs (slug, normalized_url, display_name, created_at)
        VALUES (?, ?, ?, ?)
      `);
      const now = Date.now();
      let inserted = 0;
      for (const r of rows) {
        const slug = buildSlug(r.name, r.normalized_url);
        const result = insert.run(slug, r.normalized_url, r.name, now);
        if (result.changes > 0) inserted++;
      }
      logger.info({ candidateRows: rows.length, inserted }, 'Backfilled public_product_slugs');
    },
  },
  {
    version: 14,
    description: 'Add condition column to tracker_urls (new/warehouse/refurb/open_box)',
    up: () => {
      const db = getDb();
      const cols = db.prepare("PRAGMA table_info(tracker_urls)").all() as { name: string }[];
      if (cols.some(c => c.name === 'condition')) return; // idempotent
      // SQLite supports ADD COLUMN with CHECK constraints in 3.25+. better-
      // sqlite3 ships well above that bar (4.0+), so the simple form is safe.
      db.exec(`
        ALTER TABLE tracker_urls
          ADD COLUMN condition TEXT NOT NULL DEFAULT 'new'
          CHECK(condition IN ('new', 'warehouse', 'refurb', 'open_box'))
      `);
    },
  },
  {
    version: 15,
    description: 'Doorbuster mode: per-tracker accelerated-cadence window',
    up: () => {
      const db = getDb();
      // All three columns nullable so the feature is OFF by default for every
      // existing tracker. The CHECK on doorbuster_interval_minutes enforces
      // sane lower bound when set; nullability + CHECK are idempotent on
      // re-run because we guard each ALTER on PRAGMA table_info.
      const cols = db.prepare("PRAGMA table_info(trackers)").all() as { name: string }[];
      const colNames = new Set(cols.map(c => c.name));
      if (!colNames.has('doorbuster_start_at')) {
        db.prepare('ALTER TABLE trackers ADD COLUMN doorbuster_start_at TEXT').run();
      }
      if (!colNames.has('doorbuster_end_at')) {
        db.prepare('ALTER TABLE trackers ADD COLUMN doorbuster_end_at TEXT').run();
      }
      if (!colNames.has('doorbuster_interval_minutes')) {
        db.prepare(
          `ALTER TABLE trackers ADD COLUMN doorbuster_interval_minutes INTEGER
           CHECK(doorbuster_interval_minutes IS NULL OR doorbuster_interval_minutes >= 1)`
        ).run();
      }
    },
  },
  {
    version: 16,
    description: 'Wishlist / gift mode: per-user share token, per-tracker flag, claims table',
    up: () => {
      const db = getDb();
      const userCols = db.prepare("PRAGMA table_info(users)").all() as { name: string }[];
      if (!userCols.some(c => c.name === 'wishlist_share_token')) {
        db.prepare('ALTER TABLE users ADD COLUMN wishlist_share_token TEXT').run();
        // UNIQUE on add-column not supported in some SQLite versions; create a
        // unique index instead. Partial index on non-NULL so users without a
        // generated token (the default) don't collide on NULL.
        db.prepare(
          `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_wishlist_share_token
           ON users(wishlist_share_token) WHERE wishlist_share_token IS NOT NULL`,
        ).run();
      }
      const trackerCols = db.prepare("PRAGMA table_info(trackers)").all() as { name: string }[];
      if (!trackerCols.some(c => c.name === 'is_wishlisted')) {
        db.prepare('ALTER TABLE trackers ADD COLUMN is_wishlisted INTEGER NOT NULL DEFAULT 0').run();
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS wishlist_claims (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
          claim_token TEXT NOT NULL UNIQUE,
          claimed_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_wishlist_claims_tracker ON wishlist_claims(tracker_id);
      `);
    },
  },
  {
    version: 17,
    description: "Add 'blocked' to status CHECK on trackers and tracker_urls",
    up: () => {
      const db = getDb();
      // SQLite cannot ALTER a CHECK constraint via regular DDL. The
      // "rebuild the table" pattern (used by v11 for the channel CHECK)
      // forces a DROP TABLE, which cascades through ON DELETE CASCADE /
      // SET NULL foreign keys on child rows — and pragma `foreign_keys`
      // can't be flipped mid-transaction (SQLite no-ops the change),
      // so the rebuild would silently lose tracker_url_id association
      // on price_history and notifications.
      //
      // The SQLite-blessed alternative for constraint-only changes that
      // don't affect on-disk row format is to PRAGMA writable_schema and
      // UPDATE sqlite_schema directly. better-sqlite3 normally blocks
      // sqlite_schema writes, but exposes db.unsafeMode(true) for
      // exactly this scenario. The new DDL string is parsed on the
      // next connection; bumping schema_version forces invalidation.
      const run = (sql: string): void => { db.prepare(sql).run(); };

      const oldCheck = `CHECK(status IN ('active', 'paused', 'error'))`;
      const newCheck = `CHECK(status IN ('active', 'paused', 'error', 'blocked'))`;

      const currentVersion = (db.pragma('schema_version') as { schema_version: number }[])[0].schema_version;

      db.unsafeMode(true);
      try {
        run('PRAGMA writable_schema = ON');
        try {
          // Patch any table whose stored DDL still uses the narrower
          // CHECK. Fresh DBs created from the current schema.ts already
          // have the wider one, so this UPDATE may match 0 rows on a
          // fresh install — idempotent and harmless.
          db.prepare(
            `UPDATE sqlite_schema
               SET sql = replace(sql, @oldCheck, @newCheck)
               WHERE type = 'table'
                 AND name IN ('trackers', 'tracker_urls')
                 AND sql LIKE '%' || @oldCheck || '%'`,
          ).run({ oldCheck, newCheck });
        } finally {
          run('PRAGMA writable_schema = OFF');
        }
        // Bump schema_version so SQLite re-parses the DDL on next use
        // and any prepared-statement cache invalidates.
        run(`PRAGMA schema_version = ${currentVersion + 1}`);
      } finally {
        db.unsafeMode(false);
      }
    },
  },
  {
    version: 18,
    description: "Add purchases table and 'purchased' to trackers.status CHECK",
    up: () => {
      const db = getDb();

      // Step 1: Create the new purchases table. Many-to-one with trackers;
      // tracker_url_id is nullable so deletion of a seller (ON DELETE SET NULL)
      // doesn't lose the purchase record. first_price is the snapshot of the
      // earliest observed price at purchase time so savings are stable even
      // if price_history is pruned later.
      const runDdl = (sql: string): void => { db.prepare(sql).run(); };
      runDdl(`CREATE TABLE IF NOT EXISTS purchases (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
        tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL,
        purchase_price REAL NOT NULL CHECK(purchase_price >= 0),
        quantity INTEGER NOT NULL DEFAULT 1 CHECK(quantity >= 1),
        first_price REAL NOT NULL,
        purchased_at TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )`);
      runDdl(`CREATE INDEX IF NOT EXISTS idx_purchases_tracker_id ON purchases(tracker_id)`);
      runDdl(`CREATE INDEX IF NOT EXISTS idx_purchases_purchased_at ON purchases(purchased_at)`);

      // Step 2: Widen the trackers.status CHECK to admit 'purchased'. Same
      // sqlite_schema patch pattern as v17 (rebuild-the-table cascades
      // through ON DELETE CASCADE / SET NULL FKs and loses data; see
      // tasks/lessons.md). Only patches `trackers` — `tracker_urls` keeps
      // the narrower CHECK because 'purchased' is a tracker-level state.
      const run = (sql: string): void => { db.prepare(sql).run(); };

      const oldCheck = `CHECK(status IN ('active', 'paused', 'error', 'blocked'))`;
      const newCheck = `CHECK(status IN ('active', 'paused', 'error', 'blocked', 'purchased'))`;

      const currentVersion = (db.pragma('schema_version') as { schema_version: number }[])[0].schema_version;

      db.unsafeMode(true);
      try {
        run('PRAGMA writable_schema = ON');
        try {
          // Narrow to the trackers table only — tracker_urls.status keeps
          // the v17 four-value CHECK. Idempotent: a fresh DB whose schema.ts
          // already has the wider CHECK won't match the LIKE clause.
          db.prepare(
            `UPDATE sqlite_schema
               SET sql = replace(sql, @oldCheck, @newCheck)
               WHERE type = 'table'
                 AND name = 'trackers'
                 AND sql LIKE '%' || @oldCheck || '%'`,
          ).run({ oldCheck, newCheck });
        } finally {
          run('PRAGMA writable_schema = OFF');
        }
        // Bump schema_version so SQLite re-parses the DDL on next use
        // and any prepared-statement cache invalidates.
        run(`PRAGMA schema_version = ${currentVersion + 1}`);
      } finally {
        db.unsafeMode(false);
      }
    },
  },
  {
    version: 19,
    description: "Add buy_armed/buy_quantity to trackers + purchase_intents table",
    up: () => {
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };

      // Idempotent ADD COLUMN — migrations run on fresh installs too (where
      // schema.ts already defines these), so guard on table_info.
      const cols = (db.pragma('table_info(trackers)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('buy_armed')) {
        run(`ALTER TABLE trackers ADD COLUMN buy_armed INTEGER NOT NULL DEFAULT 0 CHECK(buy_armed IN (0,1))`);
      }
      if (!cols.includes('buy_quantity')) {
        run(`ALTER TABLE trackers ADD COLUMN buy_quantity INTEGER NOT NULL DEFAULT 1 CHECK(buy_quantity >= 1)`);
      }

      run(`CREATE TABLE IF NOT EXISTS purchase_intents (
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
      )`);
      run(`CREATE INDEX IF NOT EXISTS idx_purchase_intents_tracker_id ON purchase_intents(tracker_id)`);
      run(`CREATE INDEX IF NOT EXISTS idx_purchase_intents_status ON purchase_intents(status)`);
    },
  },
  {
    version: 20,
    description: "Deal intelligence phase 1: notifications.alert_type + trackers.low_alert_mode",
    up: () => {
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };

      // Idempotent ADD COLUMN — same fresh-install guard as v19.
      const ncols = (db.pragma('table_info(notifications)') as { name: string }[]).map(c => c.name);
      if (!ncols.includes('alert_type')) {
        // 'digest' and 'back_in_stock' are reserved for roadmap phases 3/4.
        run(`ALTER TABLE notifications ADD COLUMN alert_type TEXT NOT NULL DEFAULT 'threshold'
          CHECK(alert_type IN ('threshold','low_30d','low_90d','low_all_time','back_in_stock','digest'))`);
      }
      const tcols = (db.pragma('table_info(trackers)') as { name: string }[]).map(c => c.name);
      if (!tcols.includes('low_alert_mode')) {
        run(`ALTER TABLE trackers ADD COLUMN low_alert_mode TEXT NOT NULL DEFAULT 'all'
          CHECK(low_alert_mode IN ('all','record_only','off'))`);
      }
    },
  },  {
    version: 21,
    description: "Back-in-stock (phase 4): tracker_urls availability columns",
    up: () => {
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };
      const cols = (db.pragma('table_info(tracker_urls)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('availability')) {
        run(`ALTER TABLE tracker_urls ADD COLUMN availability TEXT NOT NULL DEFAULT 'unknown'
          CHECK(availability IN ('unknown','in_stock','out_of_stock'))`);
      }
      if (!cols.includes('availability_changed_at')) {
        run(`ALTER TABLE tracker_urls ADD COLUMN availability_changed_at TEXT`);
      }
    },
  },  {
    version: 22,
    description: 'Notification read-state: read_at column for the real unread badge',
    up: () => {
      const db = getDb();
      const cols = (db.pragma('table_info(notifications)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('read_at')) {
        db.prepare('ALTER TABLE notifications ADD COLUMN read_at TEXT').run();
        // Rows that predate read-state are treated as already read — otherwise
        // every user's badge lights up with their whole alert history on upgrade.
        db.prepare("UPDATE notifications SET read_at = datetime('now')").run();
      }
    },
  },
  {
    version: 23,
    description: 'Tracker health: dormant seller state with backoff, failure_kind, AI-fallback columns',
    up: () => {
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };

      // 1. Admit 'dormant' in tracker_urls.status. Same writable_schema
      //    pattern as v17 (a table rebuild would cascade through the FKs on
      //    price_history / notifications). Only tracker_urls changes: the
      //    tracker-level status keeps its enum (all-dormant rolls up to
      //    'error', see refreshTrackerAggregates). Fresh installs already
      //    have the wider CHECK, so the UPDATE matches nothing there.
      const oldCheck = `CHECK(status IN ('active', 'paused', 'error', 'blocked'))`;
      const newCheck = `CHECK(status IN ('active', 'paused', 'error', 'blocked', 'dormant'))`;
      const currentVersion = (db.pragma('schema_version') as { schema_version: number }[])[0].schema_version;
      db.unsafeMode(true);
      try {
        run('PRAGMA writable_schema = ON');
        try {
          db.prepare(
            `UPDATE sqlite_schema
               SET sql = replace(sql, @oldCheck, @newCheck)
               WHERE type = 'table'
                 AND name = 'tracker_urls'
                 AND sql LIKE '%' || @oldCheck || '%'`,
          ).run({ oldCheck, newCheck });
        } finally {
          run('PRAGMA writable_schema = OFF');
        }
        run(`PRAGMA schema_version = ${currentVersion + 1}`);
      } finally {
        db.unsafeMode(false);
      }

      // 2. New columns (idempotent: fresh installs get them from schema.ts).
      const tuCols = (db.pragma('table_info(tracker_urls)') as { name: string }[]).map(c => c.name);
      if (!tuCols.includes('dormant_step')) {
        run('ALTER TABLE tracker_urls ADD COLUMN dormant_step INTEGER NOT NULL DEFAULT 0');
      }
      if (!tuCols.includes('next_retry_at')) {
        run('ALTER TABLE tracker_urls ADD COLUMN next_retry_at TEXT');
      }
      if (!tuCols.includes('failure_kind')) {
        run(`ALTER TABLE tracker_urls ADD COLUMN failure_kind TEXT
          CHECK(failure_kind IN ('listing_gone','captcha','blocked','no_price','timeout','network'))`);
      }
      if (!tuCols.includes('ai_fallback_day')) {
        run('ALTER TABLE tracker_urls ADD COLUMN ai_fallback_day TEXT');
      }
      if (!tuCols.includes('ai_fallback_count')) {
        run('ALTER TABLE tracker_urls ADD COLUMN ai_fallback_count INTEGER NOT NULL DEFAULT 0');
      }
      const phCols = (db.pragma('table_info(price_history)') as { name: string }[]).map(c => c.name);
      if (!phCols.includes('source')) {
        // Which extraction strategy produced the reading ('json-ld',
        // 'ai_fallback', ...). NULL for rows recorded before v23.
        run('ALTER TABLE price_history ADD COLUMN source TEXT');
      }

      // 3. Move today's auto-paused sellers to dormant.
      //
      // Telling auto from manual: two things wrote tracker_urls.status =
      // 'paused'. The auto-pause path in scheduler/cron.ts (#51), which
      // fires only at consecutive_failures >= 3 (maxConsecutiveFailures;
      // a later Check Now only raises the count), and migration v4, which
      // created each tracker's first seller by COPYING trackers.status, so
      // a tracker paused by hand before v4 got a paused seller too (with
      // the tracker's old failure count, almost always 0). A manual pause
      // since then is PUT /api/trackers/:id, which writes trackers.status
      // only. So: paused with >= 3 failures is an auto-pause (the same test
      // digest/data.ts uses); any other paused seller is a copied manual
      // pause and goes back to active, the pause staying on the tracker.
      // The literal 3 is deliberate: a migration must not change meaning if
      // the config value changes later.
      //
      // Due times are spread over the next hour (by seller id) so the
      // first tick after deploy doesn't fire every retry at Amazon at once.
      const sellers = db.prepare(
        `UPDATE tracker_urls
            SET status = 'dormant', dormant_step = 1,
                next_retry_at = datetime('now', '+' || (id % 60) || ' minutes'),
                updated_at = datetime('now')
          WHERE status = 'paused' AND consecutive_failures >= 3`,
      ).run();
      const copiedManual = db.prepare(
        `UPDATE tracker_urls SET status = 'active', updated_at = datetime('now')
          WHERE status = 'paused'`,
      ).run();

      // A tracker whose sellers were ALL auto-paused got trackers.status =
      // 'paused' from refreshTrackerAggregates' roll-up, which looks exactly
      // like a manual pause and kept it out of the scheduler even after its
      // sellers recover. Undo the roll-up for those: every seller is now
      // dormant, so the tracker rolls up to 'error'. A tracker that is
      // paused while any seller is NOT dormant was paused by hand (the
      // roll-up gives 'active' for mixed states, and a v4-copied pause is
      // active again above) and stays paused.
      //
      // The one case this can't tell apart: Andy pausing a tracker by hand
      // AFTER all its sellers had auto-paused. The UI already showed such a
      // tracker as paused (offering Resume, not Pause), so that sequence
      // needs a deliberate extra step; we read it as the auto-pause.
      const trackers = db.prepare(
        `UPDATE trackers
            SET status = 'error', updated_at = datetime('now')
          WHERE status = 'paused'
            AND EXISTS (SELECT 1 FROM tracker_urls tu WHERE tu.tracker_id = trackers.id)
            AND NOT EXISTS (
              SELECT 1 FROM tracker_urls tu
               WHERE tu.tracker_id = trackers.id AND tu.status <> 'dormant'
            )`,
      ).run();
      logger.info(
        {
          sellersToDormant: sellers.changes, copiedManualPausesCleared: copiedManual.changes,
          trackersUnpaused: trackers.changes,
        },
        'Moved auto-paused sellers to dormant',
      );
    },
  },
  {
    version: 24,
    description: 'Key Amazon on ASIN: canonical seller URLs and keys; public pages bound to trackers',
    up: () => {
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };
      // Every real DB has these tables by now; partial test fixtures that
      // pre-mark old migrations applied may not.
      const hasTable = (name: string): boolean =>
        !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
      const hasSlugs = hasTable('public_product_slugs');
      const bindSlugs = (): number => hasSlugs
        ? db.prepare(
          `UPDATE public_product_slugs
              SET tracker_id = (SELECT MIN(t.id) FROM trackers t WHERE t.normalized_url = public_product_slugs.normalized_url)
            WHERE tracker_id IS NULL`,
        ).run().changes
        : 0;

      // 1. Bind each public page to a tracker, BEFORE any key changes, so
      //    pages keep resolving whatever happens to the keys below. The
      //    oldest tracker sharing the key is the one the page was made for.
      if (hasSlugs) {
        const slugCols = (db.pragma('table_info(public_product_slugs)') as { name: string }[]).map(c => c.name);
        if (!slugCols.includes('tracker_id')) {
          run('ALTER TABLE public_product_slugs ADD COLUMN tracker_id INTEGER REFERENCES trackers(id) ON DELETE SET NULL');
        }
        run('CREATE INDEX IF NOT EXISTS idx_public_product_slugs_tracker_id ON public_product_slugs(tracker_id)');
      }
      const bound = bindSlugs();

      // 2. Amazon seller URLs to https://www.amazon.com/dp/<ASIN>. Two
      //    sellers on one tracker can collapse to the same URL (the same
      //    product pasted twice with different share links). Rule: keep the
      //    seller with the lowest position (the primary wins), move the
      //    other's price history, notifications, purchases and purchase
      //    intents onto it, then delete it. Nothing is lost, and both rows
      //    would only ever scrape the same page again. Sellers with
      //    DIFFERENT conditions (new vs warehouse) are never merged: their
      //    history means different things to the record-low logic.
      const sellers = db.prepare(
        'SELECT id, tracker_id, url, position, condition FROM tracker_urls ORDER BY tracker_id, position, id',
      ).all() as Array<{ id: number; tracker_id: number; url: string; position: number; condition: string }>;
      const setUrl = db.prepare("UPDATE tracker_urls SET url = ?, updated_at = datetime('now') WHERE id = ?");
      const moveRefs = ['price_history', 'notifications', 'purchases', 'purchase_intents']
        .filter(hasTable)
        .map(table => db.prepare(`UPDATE ${table} SET tracker_url_id = ? WHERE tracker_url_id = ?`));
      const deleteSeller = db.prepare('DELETE FROM tracker_urls WHERE id = ?');
      const keepers = new Map<string, number>(); // tracker|url|condition -> kept seller id
      let rewritten = 0;
      let merged = 0;
      for (const s of sellers) {
        const canon = normalizeAmazonUrl(s.url);
        if (!canon) continue; // not an Amazon product link: untouched
        const k = `${s.tracker_id}\u0000${canon}\u0000${s.condition}`;
        const keeper = keepers.get(k);
        if (keeper !== undefined) {
          for (const stmt of moveRefs) stmt.run(keeper, s.id);
          deleteSeller.run(s.id);
          merged++;
          logger.info({ trackerId: s.tracker_id, keptSellerId: keeper, mergedSellerId: s.id }, 'Merged duplicate Amazon seller');
          continue;
        }
        keepers.set(k, s.id);
        if (canon !== s.url) {
          setUrl.run(canon, s.id);
          rewritten++;
        }
      }

      // 3. trackers.url mirrors the primary seller's URL.
      const trackers = db.prepare('SELECT id, url, normalized_url FROM trackers').all() as Array<{
        id: number; url: string; normalized_url: string | null;
      }>;
      const setTrackerUrl = db.prepare("UPDATE trackers SET url = ?, updated_at = datetime('now') WHERE id = ?");
      const setKey = db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?');
      let trackerUrls = 0;
      let rekeyed = 0;
      for (const t of trackers) {
        const canon = normalizeAmazonUrl(t.url);
        if (canon && canon !== t.url) {
          setTrackerUrl.run(canon, t.id);
          trackerUrls++;
        }
        // 4. Re-key from the stored key, not from trackers.url: for short
        //    links (a.co, amzn.to) the scheduler already resolved the key
        //    from the page's final URL, and trackers.url still holds the
        //    short link.
        if (t.normalized_url) {
          const key = publicProductKey(t.normalized_url);
          if (key !== t.normalized_url) {
            setKey.run(key, t.id);
            rekeyed++;
          }
        }
      }

      // 5. Page keys follow. OR IGNORE: when two pages now share a product
      //    the older keeps the key; the other keeps its old key and still
      //    resolves through its tracker_id (and its old key is cleaned on
      //    the way out: publicProductKey in the route).
      const slugs = (hasSlugs
        ? db.prepare('SELECT slug, normalized_url FROM public_product_slugs ORDER BY created_at ASC, slug ASC').all()
        : []) as Array<{ slug: string; normalized_url: string }>;
      let slugsRekeyed = 0;
      for (const sl of slugs) {
        const key = publicProductKey(sl.normalized_url);
        if (key === sl.normalized_url) continue;
        const res = db.prepare('UPDATE OR IGNORE public_product_slugs SET normalized_url = ? WHERE slug = ?')
          .run(key, sl.slug);
        if (res.changes > 0) {
          slugsRekeyed++;
        } else {
          // The key went to an older page. This one keeps its old key but
          // is bound to the tracker now holding the new one, so it still
          // shows the product's data.
          db.prepare(
            `UPDATE public_product_slugs
                SET tracker_id = (SELECT MIN(t.id) FROM trackers t WHERE t.normalized_url = ?)
              WHERE slug = ? AND tracker_id IS NULL`,
          ).run(key, sl.slug);
        }
      }

      // 6. Pages that had already lost their tracker to an earlier re-key
      //    (the bug this fixes) may match one again under the new keys.
      const rebound = bindSlugs();

      logger.info(
        {
          slugsBound: bound, slugsRebound: rebound, sellersRewritten: rewritten,
          sellersMerged: merged, trackerUrls, rekeyed, slugsRekeyed,
        },
        'Keyed Amazon trackers on ASIN',
      );
    },
  },
  {
    version: 25,
    description: 'email_outbox: batch a user\'s email price alerts into one message',
    up: () => {
      // One row per seller alert waiting to be emailed. Rows of one user
      // that fall in the same window are claimed together (batch_id) and
      // sent as one email. Times are epoch ms so the window math is exact.
      // States: pending (batch_id NULL), claimed (batch_id set, sent NULL),
      // sent (sent_at_ms), failed (failed_at_ms, gave up or no recipient).
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS email_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
          tracker_url_id INTEGER REFERENCES tracker_urls(id) ON DELETE CASCADE,
          payload TEXT NOT NULL,
          created_at_ms INTEGER NOT NULL,
          batch_id TEXT,
          claimed_at_ms INTEGER,
          sent_at_ms INTEGER,
          failed_at_ms INTEGER,
          attempts INTEGER NOT NULL DEFAULT 0,
          -- After a failed send, the row waits until this time to retry.
          not_before_ms INTEGER NOT NULL DEFAULT 0,
          last_error TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_email_outbox_open
          ON email_outbox(user_id, created_at_ms)
          WHERE sent_at_ms IS NULL AND failed_at_ms IS NULL;
        CREATE INDEX IF NOT EXISTS idx_email_outbox_batch ON email_outbox(batch_id);
      `);
    },
  },
  {
    version: 26,
    description: 'patient browser: seller routing, browser_jobs, per-host state',
    up: () => {
      const db = getDb();
      // Which path checks the seller: the server's own headless Chromium, or
      // the patient browser box (scheduler/browser-box.ts). Fresh installs
      // get the column from schema.ts.
      const tuCols = (db.pragma('table_info(tracker_urls)') as { name: string }[]).map(c => c.name);
      if (!tuCols.includes('fetch_via')) {
        db.exec(`ALTER TABLE tracker_urls ADD COLUMN fetch_via TEXT NOT NULL DEFAULT 'server'
          CHECK(fetch_via IN ('server','browser_box'))`);
      }
      // One row per page load the box is asked for. Open states: queued
      // (waiting for its time), claimed (the box has it, under a lease),
      // waiting_human (the page showed a human check; the box keeps the tab
      // open for Andy). Times are epoch ms.
      db.exec(`
        CREATE TABLE IF NOT EXISTS browser_jobs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          tracker_url_id INTEGER NOT NULL REFERENCES tracker_urls(id) ON DELETE CASCADE,
          host TEXT NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('queued','claimed','waiting_human','done','failed')),
          not_before_ms INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          claimed_at_ms INTEGER,
          lease_expires_at_ms INTEGER,
          challenge_at_ms INTEGER,
          last_verdict TEXT,
          -- 1 when asked for by Check Now (alert cooldown bypassed, dormant
          -- backoff not advanced), as on the server path.
          manual INTEGER NOT NULL DEFAULT 0,
          created_at_ms INTEGER NOT NULL,
          updated_at_ms INTEGER NOT NULL,
          finished_at_ms INTEGER
        );
        -- Every page the box was handed (a retried job loads again), for the
        -- daily budget, the per-host spacing and caps, and "checked today".
        CREATE TABLE IF NOT EXISTS browser_box_loads (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          job_id INTEGER NOT NULL,
          tracker_url_id INTEGER NOT NULL REFERENCES tracker_urls(id) ON DELETE CASCADE,
          host TEXT NOT NULL,
          at_ms INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_browser_box_loads_at ON browser_box_loads(at_ms);
        CREATE INDEX IF NOT EXISTS idx_browser_box_loads_host ON browser_box_loads(host, at_ms);
        CREATE INDEX IF NOT EXISTS idx_browser_box_loads_seller ON browser_box_loads(tracker_url_id, at_ms);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_browser_jobs_one_open
          ON browser_jobs(tracker_url_id) WHERE state IN ('queued','claimed','waiting_human');
        CREATE INDEX IF NOT EXISTS idx_browser_jobs_state ON browser_jobs(state, not_before_ms);

        -- Per host: paused until (after a denial), the denial backoff step,
        -- and the local day of the last "verify" ping (at most one a day).
        CREATE TABLE IF NOT EXISTS browser_box_hosts (
          host TEXT PRIMARY KEY,
          paused_until_ms INTEGER NOT NULL DEFAULT 0,
          deny_step INTEGER NOT NULL DEFAULT 0,
          last_ping_day TEXT
        );

        -- Small key/value: next_claim_at_ms (global pacing), last_seen_ms.
        CREATE TABLE IF NOT EXISTS browser_box_state (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 27,
    description: 'releases: one row per deployed commit, with its version and notes',
    up: () => {
      // Written at startup from the deploy's release manifest
      // (server/src/release). version is vYY.MM.DD[.N], Central time.
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS releases (
          version TEXT PRIMARY KEY,
          sha TEXT NOT NULL UNIQUE,
          prev_sha TEXT,
          notes TEXT NOT NULL DEFAULT '[]',
          -- Feedback-Id trailers in the release's range, kept so the
          -- "fixed in" step (a later migration) can act on every release.
          feedback_ids TEXT NOT NULL DEFAULT '[]',
          deployed_at TEXT NOT NULL
        );
      `);
    },
  },
  {
    version: 28,
    description: 'feedback: user feedback, its screenshots, and its status history',
    up: () => {
      // Feedback is text from strangers: stored verbatim, only ever shown
      // as text. Screenshots live on disk (DATA_DIR/feedback-uploads/<file_id>.webp),
      // re-encoded, and are served only through an auth-checked route.
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS feedback (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          message TEXT NOT NULL,
          links TEXT NOT NULL DEFAULT '[]',
          page_path TEXT,
          status TEXT NOT NULL DEFAULT 'submitted'
            CHECK(status IN ('submitted','approved','in_progress','not_planned','fixed')),
          admin_note TEXT,
          fixed_in TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_feedback_user ON feedback(user_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_feedback_status ON feedback(status);

        CREATE TABLE IF NOT EXISTS feedback_attachments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          feedback_id INTEGER NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
          file_id TEXT NOT NULL UNIQUE,
          mime TEXT NOT NULL CHECK(mime = 'image/webp'),
          bytes INTEGER NOT NULL,
          width INTEGER NOT NULL,
          height INTEGER NOT NULL,
          created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_feedback_attachments_feedback ON feedback_attachments(feedback_id);

        -- Every status change: who (admin / agent / deploy), from, to, when.
        CREATE TABLE IF NOT EXISTS feedback_events (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          feedback_id INTEGER NOT NULL REFERENCES feedback(id) ON DELETE CASCADE,
          actor TEXT NOT NULL CHECK(actor IN ('user','admin','agent','deploy')),
          actor_ref TEXT,
          from_status TEXT,
          to_status TEXT NOT NULL,
          at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_feedback_events_feedback ON feedback_events(feedback_id);
      `);
    },
  },
  {
    version: 29,
    description: "tracker_urls.failure_kind admits 'not_allowed' and 'internal'",
    up: () => {
      // Same writable_schema CHECK widening as v17 / v23 (a table rebuild
      // would cascade through the FKs on price_history / notifications).
      // Fresh installs already have the wider CHECK: the UPDATE matches nothing.
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };
      const oldCheck = `CHECK(failure_kind IN ('listing_gone','captcha','blocked','no_price','timeout','network'))`;
      const newCheck =
        `CHECK(failure_kind IN ('listing_gone','captcha','blocked','no_price','timeout','network','not_allowed','internal'))`;
      const currentVersion = (db.pragma('schema_version') as { schema_version: number }[])[0].schema_version;
      db.unsafeMode(true);
      try {
        run('PRAGMA writable_schema = ON');
        try {
          db.prepare(
            `UPDATE sqlite_schema
               SET sql = replace(sql, @oldCheck, @newCheck)
               WHERE type = 'table'
                 AND name = 'tracker_urls'
                 AND sql LIKE '%' || @oldCheck || '%'`,
          ).run({ oldCheck, newCheck });
        } finally {
          run('PRAGMA writable_schema = OFF');
        }
        run(`PRAGMA schema_version = ${currentVersion + 1}`);
      } finally {
        db.unsafeMode(false);
      }
    },
  },
  {
    version: 30,
    description: 'feedback_agent_keys: hashed keys for the feedback agent API',
    up: () => {
      // Only the sha256 of a key is stored; the plain key is shown once.
      // No user link on purpose: an agent key never acts as a user.
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS feedback_agent_keys (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          key_hash TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          last_used_at TEXT,
          revoked_at TEXT
        );
      `);
    },
  },
  {
    version: 31,
    description: 'users.token_version: access tokens die when the password changes',
    up: () => {
      // Carried in every access token as `tv` and checked on each request
      // (auth/middleware.ts). setUserPassword bumps it, so every session
      // signed before a password change is refused at once. Existing tokens
      // have no tv and count as 0, so the deploy signs nobody out.
      // Idempotent: some migration tests re-run later migrations.
      const db = getDb();
      const cols = (db.pragma('table_info(users)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('token_version')) {
        db.exec(`ALTER TABLE users ADD COLUMN token_version INTEGER NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 32,
    description: 'users.must_change_password: set by an admin reset, cleared by the user',
    up: () => {
      // While set, authMiddleware refuses everything but /me, logout and
      // change-password (403 password_change_required): the admin knows the
      // temporary password, so it must not stay a working login.
      // Idempotent: some migration tests re-run later migrations.
      const db = getDb();
      const cols = (db.pragma('table_info(users)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('must_change_password')) {
        db.exec(`ALTER TABLE users ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0`);
      }
    },
  },
  {
    version: 33,
    description: 'password_reset_requests and users.email_verified_at: admin-approved emailed resets',
    up: () => {
      // A user asks; an admin approves; the link goes to the account's own
      // address (db/password-resets.ts). Only a token's sha256 is stored.
      // pw_fingerprint is sha256(password_hash) at approval: any password
      // write since then kills the link. At most one open request per user.
      // Idempotent: some migration tests re-run later migrations.
      const db = getDb();
      const cols = (db.pragma('table_info(users)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('email_verified_at')) {
        db.exec(`ALTER TABLE users ADD COLUMN email_verified_at TEXT`);
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS password_reset_requests (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          status TEXT NOT NULL CHECK (status IN
            ('pending','approved','denied','completed','expired','superseded')),
          request_count INTEGER NOT NULL DEFAULT 1,
          requested_at TEXT NOT NULL,
          last_requested_at TEXT NOT NULL,
          decided_at TEXT,
          decided_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          token_hash TEXT UNIQUE,
          token_expires_at TEXT,
          pw_fingerprint TEXT,
          email_sent_at TEXT,
          closed_at TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_pw_reset_open_per_user
          ON password_reset_requests(user_id) WHERE status IN ('pending','approved');
        CREATE INDEX IF NOT EXISTS idx_pw_reset_status ON password_reset_requests(status);
      `);
    },
  },
  {
    version: 34,
    description: 'Public pages named by scraped titles only: product_title, key-only slugs, old slugs redirect',
    up: () => {
      // A public page's name and slug used to come from the first tracker's
      // name: a user's own label ("... (Dad)"), public in /p/<slug>, the
      // deals feed and the sitemap. From here a page shows only
      // product_title, the title a scrape reads from the store's page
      // (db/tracker-title.ts), and until it has one a neutral label.
      // Additive and cheap on a live database: a nullable column, a new
      // table, and row updates (no table rewrite). Every existing page
      // moves to a slug from its product key alone, its old slug kept as a
      // redirect, and the stored copy of the tracker name is emptied, so no
      // label-bearing slug or name is served from now on, titled or not.
      // Idempotent: some migration tests re-run later migrations.
      const db = getDb();
      const hasSlugs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'public_product_slugs'").get();
      db.exec(`
        CREATE TABLE IF NOT EXISTS public_product_slug_redirects (
          old_slug TEXT PRIMARY KEY,
          slug TEXT NOT NULL,
          created_at INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_public_product_slug_redirects_slug ON public_product_slug_redirects(slug);
      `);
      if (!hasSlugs) return; // partial test fixtures only
      const cols = (db.pragma('table_info(public_product_slugs)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('product_title')) {
        db.exec('ALTER TABLE public_product_slugs ADD COLUMN product_title TEXT');
      }

      const pages = db.prepare(
        'SELECT slug, normalized_url FROM public_product_slugs WHERE product_title IS NULL ORDER BY created_at, slug',
      ).all() as Array<{ slug: string; normalized_url: string }>;
      const taken = db.prepare(
        `SELECT 1 FROM public_product_slugs WHERE slug = ?
         UNION ALL SELECT 1 FROM public_product_slug_redirects WHERE old_slug = ?`,
      );
      const move = db.prepare('UPDATE public_product_slugs SET slug = ? WHERE slug = ?');
      const repoint = db.prepare('UPDATE public_product_slug_redirects SET slug = ? WHERE slug = ?');
      const redirect = db.prepare(
        'INSERT OR REPLACE INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, ?)',
      );
      const now = Date.now();
      let moved = 0;
      for (const page of pages) {
        if (page.slug === untitledSlug(page.normalized_url)) continue; // already key-only
        let slug: string | null = null;
        for (let extra = 0; extra <= 52 && slug === null; extra += 4) {
          const candidate = untitledSlug(page.normalized_url, extra);
          if (candidate === page.slug || !taken.get(candidate, slugRedirectKey(candidate))) slug = candidate;
        }
        if (slug === null || slug === page.slug) continue;
        move.run(slug, page.slug);
        repoint.run(slug, page.slug);
        redirect.run(slugRedirectKey(page.slug), slug, now);
        moved++;
      }
      const emptied = db.prepare("UPDATE public_product_slugs SET display_name = '' WHERE display_name <> ''").run().changes;
      logger.info({ pages: pages.length, moved, namesEmptied: emptied }, 'Public pages moved to key-only slugs');
    },
  },
  {
    version: 35,
    description: 'Old public slugs stored as keyed hashes, not plain text',
    up: () => {
      // v34 kept every label-bearing slug ("rod-for-dad-...") in plain text
      // as a redirect. Each is replaced by its keyed hash (slugRedirectKey);
      // lookups hash the requested slug, so old links keep redirecting.
      // Rows only, no table rewrite. Idempotent: hashed rows are skipped.
      // A plain row whose hash is already stored can only be newer (an older
      // build wrote it after a rollback, unable to see hashed rows), so it
      // replaces the hashed one, as renamePageSlug's OR REPLACE would.
      // Freed database pages, the WAL and existing backups keep the plain
      // text until they are overwritten or deleted.
      // runMigrations also repeats this pass on every start (see there).
      logger.info({ hashed: hashPlainSlugRedirects() }, 'Old public slugs stored as keyed hashes');
    },
  },
  {
    version: 36,
    description: 'Duplicate public pages (a short link and its full URL) folded into one',
    up: () => {
      // A tracker added by a short link got a page for the short key. When
      // a scrape resolved it to a full URL that another page already owned,
      // the page kept the short key, so the product had two pages, both in
      // the sitemap. A re-key now folds the duplicate into the page that owns
      // the key (movePagesToKey); this folds the ones made before, the same
      // way. runMigrations also repeats this pass on every start (see there).
      logger.info(foldStalePages(), 'Duplicate public pages folded into one');
    },
  },
  {
    version: 37,
    description: 'Public prices counted only on the page each price was read on (page_key)',
    up: () => {
      // Public prices, history, Deals and the community low used to count
      // every price of every tracker on a product's key, so a second seller
      // on another site put its prices on the first product's page. From
      // here each price row, alert and seller's current price carries the
      // key of the page it was read on, and only that page counts it.
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };
      const cols = (table: string): string[] =>
        (db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name);
      if (!cols('tracker_urls').includes('page_key')) run('ALTER TABLE tracker_urls ADD COLUMN page_key TEXT');
      if (!cols('price_history').includes('page_key')) run('ALTER TABLE price_history ADD COLUMN page_key TEXT');
      if (!cols('notifications').includes('page_key')) run('ALTER TABLE notifications ADD COLUMN page_key TEXT');
      run('CREATE INDEX IF NOT EXISTS idx_tracker_urls_page_key ON tracker_urls(page_key)');
      run('CREATE INDEX IF NOT EXISTS idx_price_history_page_key ON price_history(page_key)');
      run('CREATE INDEX IF NOT EXISTS idx_notifications_page_key ON notifications(page_key)');
      // runMigrations repeats this fill on every start (see there).
      logger.info(fillPageKeys(), 'Price rows given the key of the page they were read on');
    },
  },
  {
    version: 38,
    description: 'Public prices counted only from structured reads (sellers\' last_source, alerts\' source)',
    up: () => {
      // A user's own CSS selector can point at any number on a product's
      // page, and an AI fallback read is a model's reading, so neither
      // counts publicly any more (lib/public-sources.ts). Price rows have
      // recorded their strategy since v23; sellers' current prices and
      // alerts now do too.
      const db = getDb();
      const run = (sql: string): number => db.prepare(sql).run().changes;
      const cols = (table: string): string[] =>
        (db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name);
      if (!cols('tracker_urls').includes('last_source')) run('ALTER TABLE tracker_urls ADD COLUMN last_source TEXT');
      if (!cols('notifications').includes('source')) run('ALTER TABLE notifications ADD COLUMN source TEXT');
      // Rows from before v23 have no source. There was no AI fallback then,
      // so such a row is a structured read or a CSS-selector one. Those of
      // trackers with a selector now are taken as the selector's (an
      // approximation: a selector that missed fell back to the pipeline, and
      // a tracker whose selector was cleared since isn't caught). The rest
      // stay without a source and count, as before.
      const selectorTrackers =
        `SELECT id FROM trackers WHERE css_selector IS NOT NULL AND TRIM(css_selector) <> ''`;
      const selectorRows = run(
        `UPDATE price_history SET source = 'css-selector'
          WHERE source IS NULL AND tracker_id IN (${selectorTrackers})`,
      );
      // A seller's current price is its latest price row's; an alert's, the
      // seller's latest price row at or before it (written in the same check).
      const sellers = run(
        `UPDATE tracker_urls SET last_source =
           (SELECT ph.source FROM price_history ph WHERE ph.tracker_url_id = tracker_urls.id ORDER BY ph.id DESC LIMIT 1)
          WHERE last_source IS NULL AND last_price IS NOT NULL`,
      );
      const alerts = run(
        `UPDATE notifications SET source =
           (SELECT ph.source FROM price_history ph
             WHERE ph.tracker_url_id = notifications.tracker_url_id AND ph.scraped_at <= notifications.sent_at
             ORDER BY ph.id DESC LIMIT 1)
          WHERE source IS NULL AND tracker_url_id IS NOT NULL`,
      );
      // A selector tracker's seller or alert with no price row to go by
      // (a current price copied from before sellers had rows, an alert older
      // than every row) is taken as the selector's too, like its rows.
      const selectorRest =
        run(`UPDATE tracker_urls SET last_source = 'css-selector'
              WHERE last_source IS NULL AND last_price IS NOT NULL AND tracker_id IN (${selectorTrackers})`)
        + run(`UPDATE notifications SET source = 'css-selector'
              WHERE source IS NULL AND tracker_url_id IS NOT NULL AND tracker_id IN (${selectorTrackers})`);
      logger.info({ selectorRows, sellers, alerts, selectorRest }, 'Price sources recorded for sellers and alerts');
    },
  },
  {
    version: 39,
    description: 'Price rows and alerts record which key rule wrote their page_key (key_rule)',
    up: () => {
      // Regional stores are keyed apart (rekeyRegionalStores). A row this
      // build keys can carry a regional seller's old US key on purpose (its
      // read landed on the US store's page), so the every-start pass must
      // tell this build's rows from an older build's: this build writes
      // key_rule 2, an older build NULL (no DEFAULT, so its INSERTs leave it
      // NULL), and the pass moves only NULL rows, then marks them 1. Rows
      // only; the pass itself runs on every start (runMigrations).
      const db = getDb();
      const run = (sql: string): void => { db.prepare(sql).run(); };
      const cols = (table: string): string[] =>
        (db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name);
      if (!cols('price_history').includes('key_rule')) run('ALTER TABLE price_history ADD COLUMN key_rule INTEGER');
      if (!cols('notifications').includes('key_rule')) run('ALTER TABLE notifications ADD COLUMN key_rule INTEGER');
      // The pass reads a seller's unchecked rows only: once they are all
      // checked, a start finds none of them.
      run('CREATE INDEX IF NOT EXISTS idx_price_history_key_unchecked ON price_history(tracker_url_id) WHERE key_rule IS NULL');
      run('CREATE INDEX IF NOT EXISTS idx_notifications_key_unchecked ON notifications(tracker_url_id) WHERE key_rule IS NULL');
    },
  },
  {
    version: 40,
    description: 'refresh_tokens.session_id: access tokens end with their session',
    up: () => {
      const db = getDb();
      const cols = refreshTokenColumns();
      // No table: a migration test's partial schema (v1 makes it).
      if (cols.length === 0) return;
      if (!cols.includes('session_id')) db.exec('ALTER TABLE refresh_tokens ADD COLUMN session_id TEXT');
      // Both columns: sessionIsLive and deleteSession match on both, and
      // with session_id alone the planner (no ANALYZE stats) picks
      // idx_refresh_tokens_user_id and walks all of the user's rows.
      db.exec('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_session_user ON refresh_tokens(session_id, user_id)');
      logger.info({ sessions: fillSessionIds() }, 'Refresh tokens given session ids');
    },
  },
  {
    version: 41,
    description: 'refresh_tokens.rotated_from: logout finds the session from a just-replaced token',
    up: () => {
      // The hash of the refresh token a rotation replaced, on its
      // replacement. Read only by logout, to name the session; never to
      // renew. Rows from before (and from an older build) have none.
      const db = getDb();
      const cols = refreshTokenColumns();
      // No table: a migration test's partial schema (v1 makes it).
      if (cols.length === 0) return;
      if (!cols.includes('rotated_from')) db.exec('ALTER TABLE refresh_tokens ADD COLUMN rotated_from TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS idx_refresh_tokens_rotated_from ON refresh_tokens(rotated_from)');
    },
  },
  {
    version: 42,
    description: 'audit_log: an append-only record of sign-ins, password, key, user and admin events',
    up: () => {
      // Written only through audit/log.ts. No foreign keys: a row outlives
      // the user or key it names. Never holds a secret (passwords, tokens,
      // invite codes, reset links, cookies, request bodies): `detail` is a
      // short text the code builds, not anything a client sent. Rows are
      // never changed (the trigger refuses an UPDATE); the nightly prune
      // deletes those past retention.
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS audit_log (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          actor_user_id INTEGER,
          event TEXT NOT NULL,
          target_type TEXT,
          target_id INTEGER,
          ip TEXT,
          detail TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_audit_log_created ON audit_log(created_at);
        CREATE INDEX IF NOT EXISTS idx_audit_log_event ON audit_log(event, id);
        CREATE INDEX IF NOT EXISTS idx_audit_log_actor ON audit_log(actor_user_id, id);
        CREATE INDEX IF NOT EXISTS idx_audit_log_target ON audit_log(target_type, target_id, id);
        CREATE TRIGGER IF NOT EXISTS audit_log_no_update BEFORE UPDATE ON audit_log
        BEGIN
          SELECT RAISE(ABORT, 'audit_log rows are never changed');
        END;
      `);
    },
  },
  {
    version: 43,
    description: 'invite_codes: deleting a user no longer fails on the invites they made or used',
    up: () => {
      // v1 made both columns plain REFERENCES users(id), so with foreign keys
      // on, deleting a user who made or used an invite failed.
      // - created_by ON DELETE SET NULL: an invite someone else used stays,
      //   as the record of that sign-up. (deleteUser removes the deleted
      //   user's unused invites first: they shouldn't let anyone in later.)
      // - used_by ON DELETE CASCADE: not SET NULL, which would make the code
      //   look unused and let it sign someone up again. The row goes with
      //   the user who used it; the audit log keeps invite.used.
      // SQLite can't change a foreign key in place, so the table is rebuilt.
      // Nothing references invite_codes, so dropping the old one touches no
      // other table. Its AUTOINCREMENT counter is carried over: invite ids
      // appear in the audit log and must not be handed out twice.
      const db = getDb();
      // No table: a migration test's partial schema.
      if ((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'invite_codes'").get() as { n: number }).n === 0) return;
      db.exec(`
        CREATE TABLE invite_codes_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          code TEXT UNIQUE NOT NULL,
          created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
          used_by INTEGER REFERENCES users(id) ON DELETE CASCADE,
          expires_at TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        -- A link to a user who is gone (a delete made with foreign keys off,
        -- e.g. in the sqlite3 shell) would fail the copy and stop the server
        -- starting: treat it as the new foreign keys would have. A gone
        -- inviter becomes NULL; an invite used by someone gone is dropped.
        -- (An unused invite from a gone inviter is kept, as it was usable
        -- before; deleteUser removes those only from now on.)
        INSERT INTO invite_codes_new (id, code, created_by, used_by, expires_at, created_at)
          SELECT id, code,
                 CASE WHEN created_by IN (SELECT id FROM users) THEN created_by END,
                 used_by, expires_at, created_at
          FROM invite_codes
          WHERE used_by IS NULL OR used_by IN (SELECT id FROM users);
        -- sqlite_sequence has no key on name: update the copy's row (made
        -- by the INSERT above when it copied any rows), else add one.
        UPDATE sqlite_sequence
          SET seq = MAX(seq, COALESCE((SELECT seq FROM sqlite_sequence WHERE name = 'invite_codes'), 0))
          WHERE name = 'invite_codes_new';
        INSERT INTO sqlite_sequence (name, seq)
          SELECT 'invite_codes_new', seq FROM sqlite_sequence
          WHERE name = 'invite_codes' AND NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name = 'invite_codes_new');
        DROP TABLE invite_codes;
        ALTER TABLE invite_codes_new RENAME TO invite_codes;
        CREATE INDEX IF NOT EXISTS idx_invite_codes_created_by ON invite_codes(created_by);
        CREATE INDEX IF NOT EXISTS idx_invite_codes_used_by ON invite_codes(used_by);
      `);
    },
  },
  {
    version: 44,
    description: "price_history.currency: older readings get their store's currency",
    up: () => {
      // Before fix/regional-currency-rest every reading was stored as 'USD'
      // whatever its store. Each gets the currency of the store it was read
      // on, by the rule new readings follow (cron.ts): the page it was read
      // on (page_key, v37), else its seller's (the page its scrapes reached,
      // else its link), else its tracker's key.
      // Only the currency code changes, never a price; a reading already
      // right is left alone, so running it again changes nothing.
      // store_currency() is lib/currency.ts currencyFor (db/connection.ts).
      const db = getDb();
      const cols = (db.pragma('table_info(price_history)') as { name: string }[]).map(c => c.name);
      // No table or no page_key: a migration test's partial schema.
      if (!cols.includes('currency') || !cols.includes('page_key')) return;
      const storeOf = `store_currency(COALESCE(
          NULLIF(page_key, ''),
          (SELECT COALESCE(NULLIF(tu.page_key, ''), tu.url) FROM tracker_urls tu WHERE tu.id = price_history.tracker_url_id),
          (SELECT COALESCE(NULLIF(t.normalized_url, ''), t.url) FROM trackers t WHERE t.id = price_history.tracker_id)))`;
      const changed = db.prepare(
        `UPDATE price_history SET currency = ${storeOf} WHERE currency IS NOT ${storeOf}`,
      ).run().changes;
      logger.info({ changed }, "Older price readings given their store's currency");
    },
  },
  {
    version: 45,
    description: 'invite_codes: drop unused invites whose inviter is gone',
    up: () => {
      // deleteUser removes a user's unused invites, but only since v43. One
      // whose inviter was deleted before that (by hand, foreign keys off) was
      // kept with no inviter, or with a link to no one, and can still sign
      // someone up until it expires. Every invite has an inviter when made
      // (createInviteCode), so these are only such leftovers. Used ones stay:
      // they record a sign-up.
      const db = getDb();
      // No table: a migration test's partial schema.
      if ((db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table' AND name = 'invite_codes'").get() as { n: number }).n === 0) return;
      const removed = db.prepare(
        `DELETE FROM invite_codes
         WHERE used_by IS NULL AND (created_by IS NULL OR created_by NOT IN (SELECT id FROM users))`,
      ).run().changes;
      logger.info({ removed }, 'Unused invites whose inviter is gone removed');
    },
  },
  {
    version: 46,
    description: 'users: last_seen_at, and a paused state for inactive accounts',
    up: () => {
      // last_seen_at: the day of the user's newest authenticated request
      // (auth/middleware.ts), written at most once a day. Existing users get
      // the deploy time: it is newer than any earlier sign-in or tracker
      // change, so nobody counts as inactive until 60 days after the deploy.
      // A user made later starts NULL until their first request.
      // paused_at / paused_reason ('inactive' or 'link'): a paused user's
      // trackers aren't checked; any authenticated request unpauses them.
      // Separate from is_active (an admin's deactivation), which refuses
      // every sign-in before the unpause can run.
      // inactivity_reminded_at: when the 60-day reminder went out.
      // Idempotent: some migration tests re-run later migrations.
      const db = getDb();
      const cols = (db.pragma('table_info(users)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('last_seen_at')) {
        db.exec(`ALTER TABLE users ADD COLUMN last_seen_at TEXT`);
        const backfilled = db.prepare(`UPDATE users SET last_seen_at = datetime('now') WHERE last_seen_at IS NULL`).run().changes;
        logger.info({ backfilled }, 'Existing users given last_seen_at = deploy time');
      }
      if (!cols.includes('paused_at')) {
        db.exec(`ALTER TABLE users ADD COLUMN paused_at TEXT`);
      }
      if (!cols.includes('paused_reason')) {
        db.exec(`ALTER TABLE users ADD COLUMN paused_reason TEXT CHECK (paused_reason IN ('inactive', 'link'))`);
      }
      if (!cols.includes('inactivity_reminded_at')) {
        db.exec(`ALTER TABLE users ADD COLUMN inactivity_reminded_at TEXT`);
      }
    },
  },
  {
    version: 47,
    description: "users: the inactivity reminder's \"I don't need my account\" link",
    up: () => {
      // The link's token is stored only as its sha256 (like a reset link's),
      // with when it stops working; one per user, cleared when used, when
      // the account is paused, or replaced by the next reminder's.
      // Idempotent: some migration tests re-run later migrations.
      const db = getDb();
      const cols = (db.pragma('table_info(users)') as { name: string }[]).map(c => c.name);
      if (!cols.includes('pause_token_hash')) {
        db.exec(`ALTER TABLE users ADD COLUMN pause_token_hash TEXT`);
      }
      if (!cols.includes('pause_token_expires_at')) {
        db.exec(`ALTER TABLE users ADD COLUMN pause_token_expires_at TEXT`);
      }
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_users_pause_token_hash ON users(pause_token_hash) WHERE pause_token_hash IS NOT NULL`);
    },
  },
  {
    version: 48,
    description: 'Which conditions count for an item, and what the user had already seen',
    up: () => {
      // Columns only, all empty: count_all_conditions is filled by the pass
      // that runs on every start (settleConditionCounting), and an older
      // build leaves it empty on the items it adds. No CHECK on
      // price_history's: adding one makes SQLite read every row.
      // Idempotent: some migration tests re-run later migrations, and some
      // have only part of the schema.
      const db = getDb();
      const add = (table: string, column: string, type: string): void => {
        const cols = (db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name);
        if (cols.length > 0 && !cols.includes(column)) db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
      };
      add('trackers', 'count_all_conditions', 'INTEGER CHECK(count_all_conditions IN (0,1))');
      add('tracker_urls', 'quiet_price', 'REAL');
      add('projects', 'quiet_total', 'REAL');
      add('notifications', 'condition', 'TEXT');
      add('price_history', 'condition', 'TEXT');
    },
  },
  {
    version: 49,
    description: "replaced_links, and price_history.replaced_link: the link a price was read on before its store's link was changed",
    up: () => {
      // The table is schema.ts's. Here one empty column; no row is written.
      // What goes when a store, an item or an account is deleted is the
      // foreign keys' doing, so an older build does it too. The index is for
      // that: without it, each line that goes reads every price.
      // Idempotent: some migration tests re-run later migrations, and some
      // have only part of the schema.
      const db = getDb();
      const cols = (db.pragma('table_info(price_history)') as { name: string }[]).map(c => c.name);
      if (cols.length === 0) return;
      if (!cols.includes('replaced_link')) {
        db.prepare('ALTER TABLE price_history ADD COLUMN replaced_link INTEGER REFERENCES replaced_links(id) ON DELETE SET NULL').run();
      }
      db.prepare('CREATE INDEX IF NOT EXISTS idx_price_history_replaced_link ON price_history(replaced_link) WHERE replaced_link IS NOT NULL').run();
    },
  },
  {
    version: 50,
    description: 'Two more alert rules: X% below the usual price, and any drop',
    up: () => {
      // Columns only, all empty: both rules start off for every item, and no
      // row is written. An older build ignores them; what it does meanwhile
      // is told from the readings (db/alert-rules.ts).
      // Idempotent: some migration tests re-run later migrations, and some
      // have only part of the schema.
      const db = getDb();
      const add = (table: string, column: string, type: string): void => {
        const cols = (db.pragma(`table_info(${table})`) as { name: string }[]).map(c => c.name);
        if (cols.length > 0 && !cols.includes(column)) db.prepare(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`).run();
      };
      add('trackers', 'below_usual_pct', 'INTEGER');
      add('trackers', 'any_drop', 'INTEGER CHECK(any_drop IN (0,1))');
      add('trackers', 'rule_state', 'TEXT');
      add('notifications', 'newer_rules', 'TEXT');
    },
  },
  {
    version: 51,
    description: "tracker_pictures: each item's product picture, by the store it came from",
    up: () => {
      // One new, empty table; no existing row is written. An older build
      // ignores it, and what it deletes still takes the lines along (foreign keys).
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS tracker_pictures (
          store_id INTEGER PRIMARY KEY REFERENCES tracker_urls(id) ON DELETE CASCADE,
          tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
          -- The file's random name (pictures/storage.ts). NULL: no picture, only tries.
          file_id TEXT UNIQUE,
          bytes INTEGER,
          width INTEGER,
          height INTEGER,
          fetched_at TEXT,
          -- Failed tries in a row, and when the next one may be.
          failures INTEGER NOT NULL DEFAULT 0,
          next_try_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_tracker_pictures_tracker_id ON tracker_pictures(tracker_id);
      `);
    },
  },
  {
    version: 52,
    description: "item_tags: the owner's own labels on their items",
    up: () => {
      // One new, empty table; no existing row is written. An older build
      // ignores it, and the items and accounts it deletes still take their
      // tags along (foreign keys).
      getDb().exec(`
        CREATE TABLE IF NOT EXISTS item_tags (
          tracker_id INTEGER NOT NULL REFERENCES trackers(id) ON DELETE CASCADE,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          tag TEXT NOT NULL,
          -- What makes two tags the same (db/tags.ts keyOf).
          tag_key TEXT NOT NULL,
          PRIMARY KEY (tracker_id, tag_key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS idx_item_tags_user ON item_tags(user_id, tag_key);
      `);
    },
  },
  {
    version: 53,
    description: 'app_keys, and trackers.app_key_id: the mark of a private item',
    up: () => {
      const db = getDb();
      // A key is revoked, never deleted, so no item loses its mark; deleting
      // the account takes both.
      db.exec(`
        CREATE TABLE IF NOT EXISTS app_keys (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          -- The user's own name for it; only they see it.
          name TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          prefix TEXT NOT NULL,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          last_used_at TEXT,
          revoked_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_app_keys_user ON app_keys(user_id);
      `);
      const has = (table: string, column: string) =>
        !!db.prepare('SELECT 1 FROM pragma_table_info(?) WHERE name = ?').get(table, column);
      if (!has('trackers', 'app_key_id')) {
        // Set once, when a key adds the item (db/private-items.ts).
        db.exec('ALTER TABLE trackers ADD COLUMN app_key_id INTEGER REFERENCES app_keys(id)');
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_trackers_app_key ON trackers(app_key_id) WHERE app_key_id IS NOT NULL');
      if (!has('public_product_slugs', 'tracker_id')) return; // partial test fixtures only
      // No public page is ever a private item's. This build never tries; an
      // older one, which doesn't know the mark, can't either: a page made for
      // a private item isn't made, and one given to it goes to the oldest
      // ordinary item for its product other than the one it leaves, as it
      // would without the private item, or to no item. A page that had no
      // item (OLD.tracker_id is NULL) keeps none.
      // A later migration that rebuilds `trackers` or `public_product_slugs`
      // drops these triggers and must make them again (migration-v53.test.ts
      // fails without them).
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS private_item_makes_no_page BEFORE INSERT ON public_product_slugs
        WHEN EXISTS (SELECT 1 FROM trackers WHERE id = NEW.tracker_id AND app_key_id IS NOT NULL)
        BEGIN
          SELECT RAISE(IGNORE);
        END;
        CREATE TRIGGER IF NOT EXISTS private_item_gets_no_page AFTER UPDATE OF tracker_id ON public_product_slugs
        WHEN EXISTS (SELECT 1 FROM trackers WHERE id = NEW.tracker_id AND app_key_id IS NOT NULL)
        BEGIN
          UPDATE public_product_slugs SET tracker_id = (
            SELECT MIN(id) FROM trackers
             WHERE normalized_url = NEW.normalized_url AND app_key_id IS NULL AND id <> OLD.tracker_id
          ) WHERE slug = NEW.slug;
        END;
      `);
    },
  },
  {
    version: 54,
    description: 'app_key_adds: what another app added; users.last_add_at',
    up: () => {
      // One new, empty table and one empty column; no existing row is written.
      // An older build ignores both; what it deletes still leaves the lines
      // as they should be (foreign keys).
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS app_key_adds (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          app_key_id INTEGER NOT NULL REFERENCES app_keys(id) ON DELETE CASCADE,
          -- The other app's own name for the add.
          ref TEXT NOT NULL,
          -- To tell the same add sent again from another one. NULL: undone before it was added.
          content_hash TEXT,
          outcome TEXT NOT NULL CHECK(outcome IN ('added', 'already_there', 'undone', 'never_added')),
          -- NULL with 'added': its owner deleted the item.
          tracker_id INTEGER REFERENCES trackers(id) ON DELETE SET NULL,
          -- The store made with it, or the one its owner put in that one's place (link_changed).
          store_id INTEGER REFERENCES tracker_urls(id) ON DELETE SET NULL,
          link_changed INTEGER NOT NULL DEFAULT 0,
          -- 1 until the first good read sets a target.
          target_pending INTEGER NOT NULL DEFAULT 0,
          -- The currency of a target that was sent.
          target_currency TEXT,
          -- The target the app itself gave the item, and the hash of the name it did.
          target_set REAL,
          target_dropped INTEGER NOT NULL DEFAULT 0,
          name_hash TEXT,
          created_at TEXT NOT NULL,
          undone_at TEXT,
          UNIQUE(app_key_id, ref)
        );
        CREATE INDEX IF NOT EXISTS idx_app_key_adds_tracker ON app_key_adds(tracker_id);
        CREATE INDEX IF NOT EXISTS idx_app_key_adds_store ON app_key_adds(store_id);
      `);
      const users = (db.pragma('table_info(users)') as { name: string }[]).map(c => c.name);
      if (users.length > 0 && !users.includes('last_add_at')) {
        // When another app last added an item for them (db/inactivity.ts).
        db.exec('ALTER TABLE users ADD COLUMN last_add_at TEXT');
      }
    },
  },
];

/**
 * Give every seller, price row and alert with no page_key one (v37). Rows
 * only; idempotent (rows that have one are skipped).
 * - A seller: its own URL's key. A primary on a store short link (a.co,
 *   amzn.to, amzn.eu) gets its tracker's key instead: the full URL its scrapes
 *   resolved it to. Any other primary whose last scrape landed elsewhere
 *   (its link redirects) keeps its own key, so its earlier prices, which may
 *   have been read on its own site, never land on the page it now reaches;
 *   its next scrape keys its new prices by the page they are read on.
 *   The page's own markup never counts, only the URL.
 * - A price row or alert: its seller's key. One whose seller was deleted
 *   (tracker_url_id NULL) gets '', and no public surface counts it.
 * Where no key can be made (a seller URL that doesn't parse) the row gets
 * '' too, so every row ends up keyed and the pass finds nothing next time.
 * Rows written before v37 had no key; after a rollback an older build
 * writes rows without one too, hence the pass on every start.
 */
function fillPageKeys(): { sellers: number; prices: number; alerts: number } {
  const d = getDb();
  const has = (table: string): boolean =>
    (d.pragma(`table_info(${table})`) as { name: string }[]).some(c => c.name === 'page_key');
  if (!has('tracker_urls') || !has('price_history') || !has('notifications')) return { sellers: 0, prices: 0, alerts: 0 };
  const sellers = d.prepare(
    `SELECT tu.id, tu.url, tu.position, t.normalized_url AS tracker_key
       FROM tracker_urls tu JOIN trackers t ON t.id = tu.tracker_id
      WHERE tu.page_key IS NULL`,
  ).all() as Array<{ id: number; url: string; position: number; tracker_key: string | null }>;
  const setSeller = d.prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ?');
  let filled = 0;
  for (const s of sellers) {
    const key = s.position === 0 && isShortLinkUrl(s.url) ? s.tracker_key : normalizeTrackerUrl(s.url);
    filled += setSeller.run(key || '', s.id).changes;
  }
  const fromSeller = (table: 'price_history' | 'notifications'): number => d.prepare(
    `UPDATE ${table} SET page_key = COALESCE((SELECT tu.page_key FROM tracker_urls tu WHERE tu.id = ${table}.tracker_url_id), '')
      WHERE page_key IS NULL`,
  ).run().changes;
  return { sellers: filled, prices: fromSeller('price_history'), alerts: fromSeller('notifications') };
}

/** A seller or tracker on a store whose key changed when regional stores were keyed apart. */
function onRegionalStore(url: string): boolean {
  return regionalStore(url) !== null || (amazonStorefront(url) ?? 'amazon.com') !== 'amazon.com';
}

/**
 * Cheap SQL pre-filter for onRegionalStore, so a start doesn't read every
 * amazon.com seller: a superset (LIKE ignores ASCII case; '.ca%' also takes
 * a port, a query, a trailing dot). It leaves out only the canonical
 * amazon.com form every amazon.com product URL is stored in.
 */
const regionalUrlFilter = (col: string): string =>
  `((${col} LIKE '%amazon.%' AND ${col} NOT LIKE 'https://www.amazon.com/%') OR ${col} LIKE '%ebay.%' OR ${col} LIKE '%.ca%')`;

/**
 * Key regional stores apart (normalizeTrackerUrl): rows keyed under their
 * brand's US key (amazon.co.uk under amazon.com, ebay.de under ebay.com)
 * move to their own store's key, and Amazon stores outside the alias table
 * (amazon.in, ...) to the ASIN key. Runs on every start, so rows an older
 * build writes after a rollback move again on re-deploy.
 *
 * Only what can be shown is moved. A stored key doesn't say which store it
 * came from, so each seller's own URL decides: a seller on a regional store
 * whose key is still its URL's old key (legacyTrackerKey) gets its URL's
 * new key, and so do its price rows and alerts that carry that old key. On
 * an Amazon store outside the alias table the key names its store, so the
 * seller's keys on that store are re-made too (a read's final URL,
 * amazon.in/<title>/dp/<asin>, becomes amazon.in/dp/<asin>). Any other row
 * read on another page (a redirect) keeps its key. A tracker moves the same
 * way, by its primary seller's URL (what cron re-keys it from), when that
 * is on a regional store. Short links (a.co, amzn.to, amzn.eu) can't be told
 * apart: their seller and tracker move on their next read; their old rows
 * stay where they are.
 *
 * Only an older build's keys are moved (key_rule, v39). This build can key
 * a regional seller's read under the old US key on purpose, when the read
 * landed on the US store's page (an eBay item id is the same on ebay.com),
 * and moving it would undo the read on every start. So:
 * - a price row or alert moves only if its key_rule is NULL (an older
 *   build's); every such row the pass has looked at, moved or not, is
 *   marked checked (1) and never looked at again, so a later start reads
 *   only what an older build wrote since (none, outside a rollback);
 * - a seller's key and its tracker's key move only if the seller's newest
 *   price row isn't this build's (2). Cron sets both from a read, and writes
 *   that read's row with them, so a newest row of 2 means this build set
 *   them. After a rollback the older build's reads are the newest, and
 *   they move again.
 *
 * Pages follow #146's rules (movePagesToKey), with one exception: a page
 * whose every tracker moves to one same new key, where no page is, moves
 * with them, slug and title included. They were all on that regional store,
 * so its title is that store's product. A page still shared with a tracker
 * that stays (a US one), or whose trackers go to different stores, follows
 * #146. A tracker left with no page for its key gets one (createSlugForUrl),
 * as after any re-key.
 */
function rekeyRegionalStores(): {
  sellers: number; prices: number; alerts: number; checked: number; trackers: number; pagesMoved: number;
} {
  const db = getDb();
  const out = { sellers: 0, prices: 0, alerts: 0, checked: 0, trackers: 0, pagesMoved: 0 };
  const has = (table: string, col: string): boolean =>
    (db.pragma(`table_info(${table})`) as { name: string }[]).some(c => c.name === col);
  if (!has('tracker_urls', 'page_key') || !has('price_history', 'key_rule') || !has('notifications', 'key_rule')) return out;

  // The new key for a row keyed `key` by a seller or tracker on `url`, or
  // null to leave it: the URL's own old key becomes its new key; and a key
  // on an Amazon store outside the alias table names its store itself
  // (amazon.in/<title>/dp/<asin>, from a read's final URL), so it is
  // re-made under the new rule if it's on the URL's store.
  const rekey = (key: string, url: string): string | null => {
    if (!onRegionalStore(url) || key === '') return null;
    const prev = legacyTrackerKey(url);
    const next = normalizeTrackerUrl(url);
    if (prev && next && key === prev && prev !== next) return next;
    const store = amazonStorefront(url);
    if (!store || regionalStore(url) || amazonStorefront(`https://${key}`) !== store) return null;
    const remade = normalizeTrackerUrl(`https://${key}`);
    return remade && remade !== key ? remade : null;
  };

  // Whether this build set a seller's (and its tracker's) key: its newest
  // price row is this build's.
  const keptByThisBuild = (seller: string): string =>
    `(SELECT ph.key_rule FROM price_history ph WHERE ph.tracker_url_id = ${seller} ORDER BY ph.id DESC LIMIT 1) IS ${KEY_RULE.regional}`;
  const hasUnchecked = (table: string, seller: string): string =>
    `EXISTS (SELECT 1 FROM ${table} r WHERE r.tracker_url_id = ${seller} AND r.key_rule IS NULL AND r.page_key IS NOT NULL)`;

  // Sellers with something to look at: unchecked rows, or a key an older
  // build may have set. Once this build has read a seller, and an older
  // build hasn't since, a start doesn't read it (all indexed lookups).
  const sellers = db.prepare(
    `SELECT tu.id, tu.url, tu.page_key, ${keptByThisBuild('tu.id')} AS kept FROM tracker_urls tu
      WHERE ${regionalUrlFilter('tu.url')}
        AND (NOT ${keptByThisBuild('tu.id')} OR ${hasUnchecked('price_history', 'tu.id')} OR ${hasUnchecked('notifications', 'tu.id')})`,
  ).all() as Array<{ id: number; url: string; page_key: string | null; kept: number }>;
  // An older build's rows not checked yet (idx_*_key_unchecked). Rows with
  // no key yet (from a build before v37) wait for fillPageKeys, which runs
  // after this pass, and are checked on a later start.
  const uncheckedKeys = db.prepare(
    `SELECT page_key FROM price_history WHERE tracker_url_id = ? AND key_rule IS NULL AND page_key IS NOT NULL
     UNION SELECT page_key FROM notifications WHERE tracker_url_id = ? AND key_rule IS NULL AND page_key IS NOT NULL`,
  ).pluck();
  // Moved rows stay unchecked until markRows, right after, marks them with the rest.
  const moveRows = (table: 'price_history' | 'notifications') => db.prepare(
    `UPDATE ${table} SET page_key = ? WHERE tracker_url_id = ? AND page_key = ? AND key_rule IS NULL`,
  );
  const markRows = (table: 'price_history' | 'notifications') => db.prepare(
    `UPDATE ${table} SET key_rule = ${KEY_RULE.checked}
      WHERE tracker_url_id = ? AND key_rule IS NULL AND page_key IS NOT NULL`,
  );
  const [movePrices, moveAlerts, markPrices, markAlerts] =
    [moveRows('price_history'), moveRows('notifications'), markRows('price_history'), markRows('notifications')];
  const setSeller = db.prepare('UPDATE tracker_urls SET page_key = ? WHERE id = ? AND page_key = ?');
  for (const s of sellers) {
    // A seller the URL filter takes but that isn't on a regional store
    // (ebay.com, a '.ca' elsewhere in the URL) has nothing to move; its
    // rows are marked checked all the same, so it isn't picked again.
    if (onRegionalStore(s.url)) {
      for (const key of uncheckedKeys.all(s.id, s.id) as string[]) {
        const next = rekey(key, s.url);
        if (!next) continue;
        out.prices += movePrices.run(next, s.id, key).changes;
        out.alerts += moveAlerts.run(next, s.id, key).changes;
      }
    }
    out.checked += markPrices.run(s.id).changes + markAlerts.run(s.id).changes;
    if (!onRegionalStore(s.url)) continue;
    const next = s.page_key === null ? null : rekey(s.page_key, s.url);
    if (next && !s.kept) out.sellers += setSeller.run(next, s.id, s.page_key).changes;
  }

  // A tracker's key follows its primary seller (cron re-keys it from that
  // seller's reads), not trackers.url, which an edit can change alone.
  const trackers = db.prepare(
    `SELECT t.id, tu.url, t.normalized_url, ${publicItemSql('t')} AS public FROM trackers t
       JOIN tracker_urls tu ON tu.tracker_id = t.id AND tu.position = 0
      WHERE ${regionalUrlFilter('tu.url')} AND NOT ${keptByThisBuild('tu.id')}`,
  ).all() as Array<{ id: number; url: string; normalized_url: string | null; public: 0 | 1 }>;
  const setTracker = db.prepare('UPDATE trackers SET normalized_url = ? WHERE id = ?');
  const movers: Array<{ id: number; prev: string; next: string }> = [];
  for (const t of trackers) {
    // A short link's URL (a.co, amzn.to, amzn.eu) is never on a regional
    // store, even when it resolves to one: rekey leaves it.
    const next = t.normalized_url === null ? null : rekey(t.normalized_url, t.url);
    if (!next) continue;
    setTracker.run(next, t.id);
    out.trackers++;
    // The rest is about public pages: as if a private item didn't exist.
    if (t.public) movers.push({ id: t.id, prev: t.normalized_url!, next });
  }
  if (movers.length === 0) return out;

  const pageOn = db.prepare('SELECT slug, tracker_id FROM public_product_slugs WHERE normalized_url = ?');
  const left = db.prepare(`SELECT 1 FROM trackers t WHERE t.normalized_url = ? AND ${publicItemSql('t')} LIMIT 1`);
  const byPrev = new Map<string, typeof movers>();
  for (const m of movers) byPrev.set(m.prev, [...(byPrev.get(m.prev) ?? []), m]);
  for (const [prev, group] of byPrev) {
    const next = group[0].next;
    if (group.some(m => m.next !== next) || left.get(prev) || pageOn.get(next)) continue;
    const page = pageOn.get(prev) as { slug: string; tracker_id: number | null } | undefined;
    if (!page || (page.tracker_id !== null && !group.some(m => m.id === page.tracker_id))) continue;
    db.prepare('UPDATE public_product_slugs SET normalized_url = ? WHERE slug = ?').run(next, page.slug);
    out.pagesMoved++;
  }
  for (const m of movers) {
    movePagesToKey(m.id, m.next);
    if (!pageOn.get(m.next)) createSlugForUrl(m.next, m.id);
  }
  // A tracker that stayed on a key whose page moved away (#146 moves an
  // untitled page with its tracker) gets a page for its key again.
  for (const prev of byPrev.keys()) {
    const stayer = db.prepare(`SELECT MIN(t.id) AS id FROM trackers t WHERE t.normalized_url = ? AND ${publicItemSql('t')}`).get(prev) as { id: number | null };
    if (stayer.id !== null && !pageOn.get(prev)) createSlugForUrl(prev, stayer.id);
  }
  return out;
}

/**
 * Run movePagesToKey for every tracker whose bound page is on another key
 * (v36). Rows only. Idempotent: a folded page is gone, a deferred page is
 * bound to a tracker still on its key, a moved page is on its tracker's
 * key, and a released page is bound to a tracker on its own key or to none.
 */
function foldStalePages(): { trackers: number; folded: number; deferred: number; moved: number; released: number } {
  const db = getDb();
  const none = { trackers: 0, folded: 0, deferred: 0, moved: 0, released: 0 };
  const hasSlugs = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'public_product_slugs'").get();
  if (!hasSlugs) return none;
  const trackers = db.prepare(
    `SELECT DISTINCT t.id, t.normalized_url FROM public_product_slugs p
       JOIN trackers t ON t.id = p.tracker_id
      WHERE t.normalized_url IS NOT NULL AND t.normalized_url <> p.normalized_url
      ORDER BY t.id`,
  ).all() as Array<{ id: number; normalized_url: string }>;
  const total = { ...none, trackers: trackers.length };
  for (const t of trackers) {
    const r = movePagesToKey(t.id, t.normalized_url);
    total.folded += r.folded;
    total.deferred += r.deferred;
    total.moved += r.moved;
    total.released += r.released;
  }
  return total;
}

/**
 * Store every plain old slug as its keyed hash (v35). Returns how many it
 * hashed. Idempotent: hashed rows are skipped. Needs settings crypto only
 * when there is a plain row to hash, and throws without it.
 */
function hashPlainSlugRedirects(): number {
  const db = getDb();
  const hasTable = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'public_product_slug_redirects'").get();
  if (!hasTable) return 0;
  const plain = db.prepare(
    'SELECT old_slug, slug, created_at FROM public_product_slug_redirects WHERE substr(old_slug, 1, ?) <> ?',
  ).all(SLUG_REDIRECT_KEY_PREFIX.length, SLUG_REDIRECT_KEY_PREFIX) as Array<{ old_slug: string; slug: string; created_at: number }>;
  const add = db.prepare('INSERT OR REPLACE INTO public_product_slug_redirects (old_slug, slug, created_at) VALUES (?, ?, ?)');
  const drop = db.prepare('DELETE FROM public_product_slug_redirects WHERE old_slug = ?');
  for (const row of plain) {
    add.run(slugRedirectKey(row.old_slug), row.slug, row.created_at);
    drop.run(row.old_slug);
  }
  return plain.length;
}

/**
 * Test hook: every migration's version, in source order. runMigrations skips
 * a version already recorded without looking at what it contained, so two
 * branches that both claim the same number would silently lose one.
 */
export function _migrationVersionsForTests(): number[] {
  return migrations.map(m => m.version);
}

export function runMigrations(): void {
  const db = getDb();

  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  const applied = new Set(
    (db.prepare('SELECT version FROM schema_migrations').all() as { version: number }[])
      .map(r => r.version)
  );

  // Run in numeric order regardless of source order in the array.
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  for (const migration of sorted) {
    if (applied.has(migration.version)) continue;

    logger.info({ version: migration.version, description: migration.description }, 'Applying migration');

    db.transaction(() => {
      migration.up();
      db.prepare('INSERT INTO schema_migrations (version) VALUES (?)').run(migration.version);
    })();

    logger.info({ version: migration.version }, 'Migration applied');
  }

  // v4 makes these indexes only on a database that predates the column it
  // adds, so a database schema.ts created fresh has neither. The passes
  // below look sellers' rows up by tracker_url_id on every start; without
  // the index each lookup scans the table. Built once (about 0.2 s per
  // million price rows on a test machine), then a no-op.
  db.prepare('CREATE INDEX IF NOT EXISTS idx_price_history_tracker_url_id ON price_history(tracker_url_id)').run();
  db.prepare('CREATE INDEX IF NOT EXISTS idx_notifications_tracker_url_id ON notifications(tracker_url_id)').run();

  // A build without v35 (after a rollback) writes old slugs in plain text,
  // which this build can't look up, so those old links 404. Re-upgrading
  // without deleting schema_migrations row 35 wouldn't rerun v35, so its
  // pass runs on every start: one small table, a no-op once all are hashed.
  const hashed = db.transaction(hashPlainSlugRedirects)();
  if (hashed > 0) logger.warn({ hashed }, 'Hashed old public slugs an older build stored in plain text');

  // Before the passes below, which move pages along with their items.
  const taken = db.transaction(takePagesOffPrivateItems)();
  if (taken.moved + taken.deleted > 0) logger.warn(taken, 'Took public pages off private items');

  // Regional stores are keyed apart (amazon.co.uk/dp/<asin>, not
  // amazon.com/dp/<asin>). Every start, before the page pass below, so rows
  // an older build keys the old way move again after a rollback. Reads only
  // URLs that can be on a regional store; a no-op once all are moved.
  const regional = db.transaction(rekeyRegionalStores)();
  if (regional.sellers + regional.prices + regional.alerts + regional.checked + regional.trackers + regional.pagesMoved > 0) {
    logger.warn(regional, 'Keyed regional-store sellers, prices, alerts and trackers apart from their US store');
  }

  // Likewise a build without v36 leaves a short link's page behind when its
  // tracker resolves to a key another page owns, and that tracker is never
  // re-keyed again, so v36's pass runs on every start too. It also lets go
  // of a titled page an older build left bound to a tracker that moved to
  // another product (item C). One join; once pages follow their trackers it
  // finds nothing or changes nothing.
  const stale = db.transaction(foldStalePages)();
  if (stale.folded + stale.deferred + stale.moved + stale.released > 0) {
    logger.warn(stale, 'Fixed public pages an older build left off their trackers\' keys');
  }

  // A build without v37 writes sellers, prices and alerts with no page_key,
  // which no public surface counts; v37's fill runs on every start too. It
  // reads only rows with no key (indexed), so it is a no-op once all have one.
  const keyed = db.transaction(fillPageKeys)();
  if (keyed.sellers + keyed.prices + keyed.alerts > 0) {
    logger.warn(keyed, 'Gave page keys to sellers and prices an older build wrote without one');
  }

  // Likewise a build without v38 updates a seller's price but not its
  // last_source, and writes alerts with no source (counted publicly), so
  // v38's fill runs on every start too.
  const sourced = db.transaction(healPriceSources)();
  if (sourced.sellers + sourced.alerts > 0) {
    logger.warn(sourced, 'Gave price sources to sellers and alerts an older build left without one');
  }

  // A build without v48 adds items with no setting, and takes every item's
  // price from all its stores whatever their condition. Reads only items with
  // no setting or with a store that doesn't count.
  const counting = db.transaction(settleConditionCounting)();
  if (counting.settings + counting.prices > 0) {
    logger.warn(counting, 'Set which conditions count on items without a setting, and worked their prices out again');
  }

  // A build without v40 (after a rollback) stores refresh tokens with no
  // session id; v40's fill runs on every start too, so each gets its own.
  // Their sessions' access tokens have no sid and are refused; the client
  // renews, and the renewal signs one with the id given here.
  const sessions = refreshTokenColumns().includes('session_id') ? fillSessionIds() : 0;
  if (sessions > 0) logger.warn({ sessions }, 'Gave session ids to refresh tokens an older build stored without one');
}

/** refresh_tokens' columns; none when the table doesn't exist. */
function refreshTokenColumns(): string[] {
  return (getDb().pragma('table_info(refresh_tokens)') as { name: string }[]).map(c => c.name);
}

/**
 * The every-start half of v38, for what a build without it leaves behind:
 * - a seller whose `last_source` isn't its latest price row's (that build
 *   recorded a price with its row's source but left last_source as it was)
 *   gets the row's, but only when its `last_price` is that row's price. A
 *   seller whose price isn't its latest row's (this build crashed between
 *   writing the row and the seller) keeps its own source: pairing its old
 *   price with the new row's source could make a CSS-selector price public;
 *   its next read fixes both;
 * - an alert from the last week (all Deals shows) with no source gets the
 *   source of its seller's latest row at or before it, as in v38.
 * A seller with no price rows keeps what v38 gave it. Each part is a no-op
 * once this build has written everything.
 */
function healPriceSources(): { sellers: number; alerts: number } {
  const db = getDb();
  const latestSource =
    '(SELECT ph.source FROM price_history ph WHERE ph.tracker_url_id = tracker_urls.id ORDER BY ph.id DESC LIMIT 1)';
  const latestPrice =
    '(SELECT ph.price FROM price_history ph WHERE ph.tracker_url_id = tracker_urls.id ORDER BY ph.id DESC LIMIT 1)';
  const sellers = db.prepare(
    `UPDATE tracker_urls SET last_source = ${latestSource}
      WHERE last_price IS NOT NULL
        AND last_price = ${latestPrice}
        AND last_source IS NOT ${latestSource}`,
  ).run().changes;
  const alertSource = `(SELECT ph.source FROM price_history ph
      WHERE ph.tracker_url_id = notifications.tracker_url_id AND ph.scraped_at <= notifications.sent_at
      ORDER BY ph.id DESC LIMIT 1)`;
  // Only alerts that get a source count as changed (a pre-v23 row has none).
  const alerts = db.prepare(
    `UPDATE notifications SET source = ${alertSource}
      WHERE source IS NULL AND tracker_url_id IS NOT NULL AND sent_at >= datetime('now', '-7 days')
        AND ${alertSource} IS NOT NULL`,
  ).run().changes;
  return { sellers, alerts };
}
