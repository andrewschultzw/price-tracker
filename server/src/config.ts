import { resolve } from 'path';

/**
 * Secure attribute for auth cookies. Defaults to the production flag,
 * but that conflates "production" with "served over HTTPS": self-hosted
 * deployments often run NODE_ENV=production on plain HTTP inside a LAN,
 * and browsers silently reject Secure cookies on http:// — which breaks
 * login entirely (issue #76). COOKIE_SECURE=false opts those
 * deployments out; COOKIE_SECURE=true forces it on anywhere else.
 * Anything on the public internet should stay on HTTPS + the default.
 */
export function resolveCookieSecure(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.COOKIE_SECURE !== undefined && env.COOKIE_SECURE !== '') {
    return env.COOKIE_SECURE !== 'false';
  }
  return env.NODE_ENV === 'production';
}

const DEFAULT_PUBLIC_URL = 'https://prices.schultzsolutions.tech';

/**
 * The address users reach the app at, for links that leave it (push click
 * URLs). PUBLIC_URL if it is a plain http(s) URL (no credentials, query,
 * hash, whitespace or backslash), normalised to origin + path with trailing
 * slashes stripped; else the default. A bad value is warned about, never
 * fatal (on the console, not the logger: logger.ts imports this file).
 */
export function resolvePublicUrl(env: NodeJS.ProcessEnv = process.env): string {
  const raw = env.PUBLIC_URL?.trim();
  if (!raw) return DEFAULT_PUBLIC_URL;
  try {
    const u = new URL(raw);
    const plain = (u.protocol === 'http:' || u.protocol === 'https:')
      && !u.username && !u.password && !u.search && !u.hash
      && !/[\s\\?#]/.test(raw) // also catches an empty "?" or "#", which URL hides
      && /^https?:\/\//i.test(raw); // not the lenient "http:host" form
    if (plain) return (u.origin + u.pathname).replace(/\/+$/, '');
  } catch {
    // not a URL: warn below
  }
  console.warn(`WARN: PUBLIC_URL is not a valid http(s) URL; using ${DEFAULT_PUBLIC_URL}`);
  return DEFAULT_PUBLIC_URL;
}

export const config = {
  port: parseInt(process.env.PORT || '3100', 10),
  databasePath: resolve(process.env.DATABASE_PATH || './data/price-tracker.db'),
  discordWebhookUrl: process.env.DISCORD_WEBHOOK_URL || '',
  nodeEnv: process.env.NODE_ENV || 'development',
  defaultCheckInterval: 360, // minutes
  // Default per-(tracker, seller, channel) re-alert window when the user hasn't set
  // `<channel>_cooldown_hours`. 72h: at 6h the same price re-alerted 4x/day on every
  // channel (~170 threshold alerts x3 channels in one week, 2026-11).
  notificationCooldownHours: 72,
  maxConsecutiveFailures: 3,
  // Dormant backoff (days until the next retry) by dormant_step 1, 2, 3.
  // A seller that hits maxConsecutiveFailures, or whose listing is gone,
  // goes dormant at step 1; each failed retry moves one step on and stays
  // at the last. A success returns it to active and resets the step.
  dormantBackoffDays: [1, 3, 7] as const,
  maxConcurrentScrapes: 2,
  // Scrape retry policy. We retry the page fetch on transient failures
  // (network errors, timeouts, 5xx) but not on deterministic ones (4xx,
  // extraction failures). See server/src/scraper/retry.ts.
  scrapeMaxRetries: parseInt(process.env.SCRAPE_MAX_RETRIES || '2', 10),
  scrapeRetryBaseMs: parseInt(process.env.SCRAPE_RETRY_BASE_MS || '1000', 10),
  // One shared rate pool for all Shopify-hosted stores (scraper/shopify-pool.ts).
  shopifyMinGapMs: parseInt(process.env.SHOPIFY_MIN_GAP_MS || '5000', 10),
  shopifyBackoffBaseMs: parseInt(process.env.SHOPIFY_BACKOFF_BASE_MS || '60000', 10),
  shopifyBackoffMaxMs: parseInt(process.env.SHOPIFY_BACKOFF_MAX_MS || '3600000', 10),
  // Plausibility guard. A scrape that would otherwise fire an alert is
  // suppressed when its price is below this fraction of the seller's
  // trailing median (warm) or last_price (cold-start). Confirmation
  // re-scrape decides whether to fire the alert. Set to 0 to disable
  // the guard entirely. See docs/superpowers/specs/2026-04-27-
  // plausibility-guard-design.md.
  plausibilityGuardDropThreshold: parseFloat(
    process.env.PLAUSIBILITY_GUARD_DROP_THRESHOLD || '0.5',
  ),
  // Auth
  jwtSecret: process.env.JWT_SECRET || (process.env.NODE_ENV === 'production' ? '' : 'dev-secret-do-not-use-in-prod'),
  jwtAccessExpirySeconds: 900,       // 15 minutes
  jwtRefreshExpiryDays: 30,
  bcryptRounds: 12,
  // Per-user invite quotas. Default 3 unused/active invites per non-admin
  // user; admins bypass entirely. Default expiry is 30 days when callers
  // omit `expires_at`. See:
  // docs/superpowers/specs/2026-05-06-per-user-invite-quotas-design.md
  defaultInviteQuota: 3,
  defaultInviteExpiryDays: 30,
  // Outbound email (Gmail SMTP). All five values required for the email
  // channel to be usable; if any is missing, email sends throw a clear
  // "email channel not configured" error and the Settings UI shows a
  // greyed-out card with an admin hint.
  smtpHost: process.env.SMTP_HOST || '',
  smtpPort: parseInt(process.env.SMTP_PORT || '465', 10),
  smtpUser: process.env.SMTP_USER || '',
  smtpPass: process.env.SMTP_PASS || '',
  smtpFrom: process.env.SMTP_FROM || '',
  isProduction: process.env.NODE_ENV === 'production',
  cookieSecure: resolveCookieSecure(),
  // Where users reach the app, for links in pushes (see resolvePublicUrl).
  publicUrl: resolvePublicUrl(),
  // AI Buyer's Assistant (Claude API)
  // NB: AI_ENABLED is read directly from process.env in client.ts, generators.ts,
  // and cron.ts so test env mutations (process.env.AI_ENABLED = 'true' in
  // beforeEach) take effect at call-time. Don't add a cached `aiEnabled` field
  // here — it would be a stale snapshot under tests.
  anthropicApiKey: process.env.ANTHROPIC_API_KEY || '',
  // Alert copy: short, and races a 3s timeout.
  aiModel: process.env.AI_MODEL || 'claude-haiku-5-5',
  // Nightly summaries: the longest text, no tight timeout.
  aiSummaryModel: process.env.AI_SUMMARY_MODEL || 'claude-sonnet-5-5',
  aiAlertCopyTimeoutMs: 3000,
  aiSummaryStalenessDays: 7,
  // Price-extraction fallback (scraper/ai-fallback.ts): Haiku calls allowed
  // per seller per UTC day when every deterministic strategy fails. At the
  // default 6h interval a seller is checked ~4x/day, so 2 covers a bad day
  // without paying for every tick of a page that never parses.
  aiFallbackDailyCapPerSeller: parseInt(process.env.AI_FALLBACK_DAILY_CAP || '2', 10),
  // Web Push (PWA notifications)
  webPushVapidPublic: process.env.WEB_PUSH_VAPID_PUBLIC_KEY || '',
  webPushVapidPrivate: process.env.WEB_PUSH_VAPID_PRIVATE_KEY || '',
  webPushSubject: process.env.WEB_PUSH_SUBJECT || '',
  // Amazon Associates affiliate tag. When set, all Amazon URLs the
  // API returns get `?tag=<tag>` appended on the way out. Empty
  // string disables the feature (no rewrite, no disclosure footer).
  // Compliance: rewritten URLs are sent to UI and public pages only.
  // Email channel is NOT tagged (Amazon ToS section 5(b) prohibits
  // affiliate links in email); push channels (Discord/ntfy/webhook/
  // web_push) currently also skip the rewrite to keep notification
  // bodies copy-pasteable, but could opt in later.
  amazonAffiliateTag: process.env.AMAZON_AFFILIATE_TAG || '',
  // Buy-on-trigger (autonomous purchasing v1). armExpiryHours: how long an
  // armed/approved intent stays actionable before the expiry sweep retires
  // it. reArmCooldownHours: after an intent expires or is marked
  // not-completed, suppress re-arming the same tracker for this long so a
  // deal sitting below threshold doesn't nag every cron tick.
  armExpiryHours: parseInt(process.env.ARM_EXPIRY_HOURS || '24', 10),
  reArmCooldownHours: parseInt(process.env.RE_ARM_COOLDOWN_HOURS || '24', 10),
};

if (config.isProduction && !process.env.JWT_SECRET) {
  console.error('FATAL: JWT_SECRET environment variable is required in production');
  process.exit(1);
}

/**
 * True when all SMTP config values needed to send email are present.
 * Used by notification code to throw a clear "not configured" error and
 * by the Settings UI to decide whether to expose the email card.
 */
export function isEmailConfigured(): boolean {
  return missingEmailSettings().length === 0;
}

/** The names of the settings email still needs. Names only, never a value. */
export function missingEmailSettings(): string[] {
  return Object.entries({
    SMTP_HOST: config.smtpHost, SMTP_PORT: config.smtpPort, SMTP_USER: config.smtpUser,
    SMTP_PASS: config.smtpPass, SMTP_FROM: config.smtpFrom,
  }).filter(([, value]) => !value).map(([name]) => name);
}

/**
 * True when all VAPID values needed to send Web Push are present.
 * The actual sender (`server/src/notifications/web-push.ts`) reads from
 * `process.env` directly so test env mutations work, but consumers that
 * need the boolean (e.g. startup banner, future Settings UI hint) should
 * use this helper.
 */
export function isWebPushConfigured(): boolean {
  return missingWebPushSettings().length === 0;
}

/** The names of the settings push still needs. Names only, never a value. */
export function missingWebPushSettings(): string[] {
  return Object.entries({
    WEB_PUSH_VAPID_PUBLIC_KEY: config.webPushVapidPublic,
    WEB_PUSH_VAPID_PRIVATE_KEY: config.webPushVapidPrivate,
    WEB_PUSH_SUBJECT: config.webPushSubject,
  }).filter(([, value]) => !value).map(([name]) => name);
}

/**
 * True when the Amazon Associates tag is configured. The API
 * serialization layer skips the rewrite when this is false; the
 * client renders the disclosure footer only when this is true (via
 * the public `/api/config/public` endpoint).
 */
export function isAmazonAffiliateConfigured(): boolean {
  return config.amazonAffiliateTag.trim() !== '';
}
