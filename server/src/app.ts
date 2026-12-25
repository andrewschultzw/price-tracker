import express from 'express';
import cors from 'cors';
import cookieParser from 'cookie-parser';
import { resolve } from 'path';
import { config, isAmazonAffiliateConfigured } from './config.js';
import { authMiddleware, adminMiddleware, bearerUser } from './auth/middleware.js';
import { getDb } from './db/connection.js';
import { apiKeyMiddleware } from './auth/apiKey.js';
import authRoutes from './routes/auth.js';
import passwordResetRoutes from './routes/password-reset.js';
import accountPauseRoutes from './routes/account-pause.js';
import { mountAdminPasswordResets } from './routes/admin-password-resets.js';
import { mountAuthRateLimits } from './auth/rate-limits.js';
import adminRoutes, { mountResetPassword, mountAdminAudit } from './routes/admin.js';
import trackerRoutes from './routes/trackers.js';
import manyLinksRoutes from './routes/many-links.js';
import priceRoutes from './routes/prices.js';
import settingsRoutes from './routes/settings.js';
import apiTokenRoutes from './routes/api-tokens.js';
import { mountAppItems } from './routes/app-items.js';
import { mountAppKeys } from './routes/app-keys.js';
import inviteRoutes from './routes/invites.js';
import releaseRoutes from './routes/releases.js';
import notificationRoutes from './routes/notifications.js';
import projectsRoutes from './routes/projects.js';
import webPushRoutes from './routes/web-push.js';
import publicProductRoutes, { publicPageRedirect, sitemapHandler } from './routes/public-products.js';
import wishlistRoutes from './routes/wishlist.js';
import publicWishlistRoutes from './routes/public-wishlist.js';
import { trackerPurchasesRouter, purchasesRouter } from './routes/purchases.js';
import { buyRouter } from './routes/buy.js';
import savingsRoutes from './routes/savings.js';
import { faviconRouter } from './routes/favicon.js';
import { picturesRouter } from './routes/pictures.js';
import browserBoxRoutes from './routes/browser-box.js';
import { mountFeedback } from './routes/feedback.js';
import { mountAdminFeedback } from './routes/admin-feedback.js';
import { mountAgentFeedback } from './routes/agent-feedback.js';
import { appErrorHandler } from './lib/http-errors.js';
import { currentRelease } from './release/releases.js';
import { rememberRequest } from './lib/crash-handlers.js';

// Helper: count cumulative AI failures across all trackers
function countAIFailures(): number {
  const result = getDb().prepare(`
    SELECT COALESCE(SUM(ai_failure_count), 0) AS n FROM trackers
  `).get() as { n: number };
  return result.n ?? 0;
}

// Helper: soft-auth. The user a Bearer access token stands for, with the same
// checks as authMiddleware (active, current token version, role from the
// row), or null.
function tryDecodeAuth(req: express.Request) {
  return bearerUser(req.headers.authorization);
}

/**
 * The Express app: every middleware, router and handler, in order, ending
 * with appErrorHandler. index.ts runs the startup (crash handlers, crypto,
 * schema) first, then builds it and listens. Built here so tests can walk
 * the real stack.
 */
export function createApp(): express.Express {
  const app = express();

  // Exactly one reverse-proxy hop (NPM on CT 100) sits in front of this app in
  // production and sets X-Forwarded-For. trust proxy = 1 makes req.ip the real
  // client address — the auth rate limiter keys on it, so without this every
  // external visitor shared one bucket (and express-rate-limit v7 threw
  // ERR_ERL_UNEXPECTED_X_FORWARDED_FOR on every limited request). Deliberately
  // 1, not true: trusting arbitrary XFF chains would let a client spoof its own
  // IP and sidestep the limiter.
  app.set('trust proxy', 1);

  // Each request's method and path, for a crash log that happens during it.
  app.use(rememberRequest);

  // CORS - lock down in production
  app.use(cors({
    origin: config.isProduction ? 'https://prices.schultzsolutions.tech' : true,
    credentials: true,
  }));
  // The patient browser's API parses its own (large) bodies after checking
  // its service token, so it sits before the app-wide 100kb JSON parser.
  app.use('/api/browser-box', browserBoxRoutes);
  // Feedback submissions carry screenshots (up to 12mb), so the feedback
  // routes also come before the app-wide parser and raise the limit on their
  // submit route only (routes/feedback.ts).
  mountFeedback(app);
  // Another app's items: X-App-Key only, its own chain, which checks the key
  // before it reads a body. It never sets req.user.
  mountAppItems(app);
  app.use(express.json());
  // The feedback agent's API: X-Agent-Key only, its own chain. Not behind the
  // API-key or cookie middleware (those are mounted per path below, none on
  // /api/agent), and it never sets req.user.
  mountAgentFeedback(app);
  app.use(cookieParser());

  // Rate limiting on auth endpoints (login, register, renewal)
  mountAuthRateLimits(app);

  // Auth routes (public - middleware applied per-route inside)
  // Admin-approved password resets: request, check and use a link (public).
  app.use('/api/auth/password-reset', passwordResetRoutes);
  // The inactivity reminder's "I don't need my account" link (public).
  app.use('/api/auth/account-pause', accountPauseRoutes);
  app.use('/api/auth', authRoutes);

  // Public favicon proxy (intentionally no auth — favicons aren't sensitive
  // and unauthenticated <img> tags are simpler than cookie-gated assets).
  app.use('/api/favicon', faviconRouter);
  // Product pictures, by a random id only the owner's views name (no auth, as above).
  app.use('/api/pictures', picturesRouter);

  // Public anonymous wishlist surface (token-gated, no auth). Mounted before
  // the broader /api/public mount so the more-specific path wins. Spec:
  // docs/superpowers/specs/2026-05-07-wishlist-mode-design.md
  app.use('/api/public/wishlist', publicWishlistRoutes);

  // Public product pages (intentionally no auth — anonymous CamelCamelCamel-
  // style aggregated price-history. Mount BEFORE the auth-gated routes so
  // no middleware accidentally gates access). Spec:
  // docs/superpowers/specs/2026-05-06-public-product-pages-design.md
  app.use('/api/public', publicProductRoutes);

  // Sitemap at root path so search engines can discover it via robots.txt
  // without needing the /api prefix.
  app.get('/sitemap.xml', sitemapHandler);
  // An old public-page slug: 301 to the current one (else the client app).
  app.get('/p/:slug', publicPageRedirect);

  // Public config endpoint — exposes flags + non-sensitive values the
  // client needs at boot to render compliance UI (Amazon Associates
  // disclosure footer when affiliate tagging is on) and the Settings
  // page's "Affiliate status" card. No auth: rendered on public pages
  // too, and `amazon_affiliate_tag` is intrinsically public (it's
  // appended to every Amazon URL we serve, so anyone who clicks one
  // sees it anyway).
  app.get('/api/public/config', (_req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      amazon_affiliate_enabled: isAmazonAffiliateConfigured(),
      amazon_affiliate_tag: isAmazonAffiliateConfigured() ? config.amazonAffiliateTag : null,
      // The release users see in the footer (vYY.MM.DD[.N], or "dev").
      version: currentRelease().version,
    });
  });

  // Protected API routes
  // Before the items: their /:id would take "many".
  app.use('/api/trackers/many', apiKeyMiddleware, authMiddleware, manyLinksRoutes);
  app.use('/api/trackers', apiKeyMiddleware, authMiddleware, trackerRoutes);
  app.use('/api/trackers', apiKeyMiddleware, authMiddleware, priceRoutes);
  app.use('/api/trackers', apiKeyMiddleware, authMiddleware, trackerPurchasesRouter);
  app.use('/api/purchases', apiKeyMiddleware, authMiddleware, purchasesRouter);
  app.use('/api/savings', apiKeyMiddleware, authMiddleware, savingsRoutes);
  app.use('/api/buy', apiKeyMiddleware, authMiddleware, buyRouter);
  // Cookie-only, so before the general /api/settings mount.
  mountAppKeys(app);
  app.use('/api/settings/api-tokens', apiKeyMiddleware, authMiddleware, apiTokenRoutes);
  app.use('/api/settings', apiKeyMiddleware, authMiddleware, settingsRoutes);
  app.use('/api/invites', apiKeyMiddleware, authMiddleware, inviteRoutes);
  app.use('/api/releases', apiKeyMiddleware, authMiddleware, releaseRoutes);
  app.use('/api/notifications', apiKeyMiddleware, authMiddleware, notificationRoutes);
  // The feedback inbox is cookie-only: no API-key middleware, and its cookieOnly
  // guard refuses a key, so mounting it elsewhere can't let a key in. It must
  // still stay before the general /api/admin mount: that mount's authMiddleware
  // sets req.user from the cookie, and cookieOnly would then refuse every
  // legitimate inbox request.
  mountAdminFeedback(app);
  // Likewise cookie-only, and before the general admin mount.
  mountResetPassword(app);
  mountAdminAudit(app);
  mountAdminPasswordResets(app);
  app.use('/api/admin', apiKeyMiddleware, authMiddleware, adminMiddleware, adminRoutes);
  app.use('/api/projects', apiKeyMiddleware, authMiddleware, projectsRoutes);
  app.use('/api/web-push', apiKeyMiddleware, authMiddleware, webPushRoutes);
  app.use('/api/wishlist', apiKeyMiddleware, authMiddleware, wishlistRoutes);

  app.get('/api/health', (req, res) => {
    const baseFields = { status: 'ok', timestamp: new Date().toISOString(), version: currentRelease().version };

    const user = tryDecodeAuth(req);
    if (user?.role !== 'admin') {
      return res.json(baseFields);
    }

    // Admin observability fields. Only metrics with real accumulators are
    // reported — four hard-coded-0 placeholders (summary failures, alert-copy
    // timeouts, latency, cache hit rate) were removed 2026-07-24: a metric
    // that always reads 0 is worse than its absence. Re-add per metric when a
    // real counter exists to back it.
    const aiFields = {
      ai_enabled: process.env.AI_ENABLED === 'true',
      ai_verdict_failures_total: countAIFailures(),
    };
    res.json({ ...baseFields, ...aiFields });
  });

  // Serve frontend in production
  const clientDist = resolve(import.meta.dirname, '../../client/dist');
  app.use(express.static(clientDist));
  app.get('*', (_req, res) => {
    res.sendFile(resolve(clientDist, 'index.html'));
  });

  // Last: anything a route threw. Generic message out, full detail to the log.
  app.use(appErrorHandler);
  return app;
}
