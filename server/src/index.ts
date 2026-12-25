import { dirname, resolve } from 'path';
import { config, missingEmailSettings, missingWebPushSettings } from './config.js';
import { initializeSchema } from './db/schema.js';
import { closeDb } from './db/connection.js';
import { generateSetupToken } from './routes/auth.js';
import { createApp } from './app.js';
import { sweepResetRequests } from './db/password-resets.js';
import { startScheduler, stopScheduler, waitForBackgroundAlerts } from './scheduler/cron.js';
import { stopAllGoes } from './many-links/goes.js';
import { logBrowserBoxSettings } from './scheduler/browser-box.js';
import { waitForEmailOutboxIdle } from './notifications/email-outbox.js';
import { tellOwnersOfRefusedAddress } from './notifications/alert-address.js';
import { startBackfillCron, stopBackfillCron } from './ai/backfill-cron.js';
import { startDigestCron, stopDigestCron } from './digest/cron.js';
import { closeBrowser } from './scraper/browser.js';
import { getUserCount, deleteExpiredRefreshTokens } from './db/user-queries.js';
import { initSettingsCrypto } from './crypto/settings-crypto.js';
import { logger } from './logger.js';
import { startRelease } from './release/releases.js';
import { probeImageSupport } from './feedback/images.js';
import { sweepFeedbackFiles } from './feedback/maintenance.js';
import { sweepAppAdds } from './app-keys/adds.js';
import { stopPictures, sweepPictures } from './pictures/queue.js';
import { installCrashHandlers } from './lib/crash-handlers.js';

// First (after the imports have loaded): a crash anywhere from here on is
// logged, written out before the exit, and exits for a restart.
installCrashHandlers();

// Initialize crypto BEFORE the database so migration v3 (which encrypts
// existing webhook settings rows) can use it during initializeSchema().
initSettingsCrypto(process.env.SETTINGS_ENCRYPTION_KEY);
logger.info('Settings crypto initialized');

// Initialize database
initializeSchema();
logger.info('Database initialized');

// The release this build is: the deploy writes dist/release.json next to
// this file (none in dev: "dev"). Never throws; see startRelease.
startRelease(resolve(import.meta.dirname, 'release.json'), dirname(config.databasePath));

// First-run setup check
const userCount = getUserCount();
if (userCount === 0) {
  const token = generateSetupToken();
  const baseUrl = config.isProduction
    ? 'https://prices.schultzsolutions.tech'
    : `http://localhost:${config.port}`;
  logger.info('==========================================================');
  logger.info('FIRST-RUN SETUP: No users found. Create your admin account:');
  logger.info(`${baseUrl}/setup?token=${token}`);
  logger.info('==========================================================');
}

const app = createApp();

const server = app.listen(config.port, () => {
  logger.info(`Price Tracker running on port ${config.port}`);
  const missingPush = missingWebPushSettings();
  if (missingPush.length > 0) logger.warn({ missing: missingPush }, 'Push notifications are off: settings missing');
  const missingEmail = missingEmailSettings();
  if (missingEmail.length > 0) logger.warn({ missing: missingEmail }, 'Email is off: settings missing');
  logBrowserBoxSettings();
  startScheduler();
  startBackfillCron();
  startDigestCron();
  tellOwnersOfRefusedAddress().catch(err => logger.error({ err }, 'Checking the saved alert addresses failed'));
  void probeImageSupport();
});

// Periodic cleanup of expired refresh tokens (every hour)
const cleanupInterval = setInterval(() => {
  deleteExpiredRefreshTokens();
  // Password reset requests: expire stale open ones, delete closed ones
  // past retention (db/password-resets.ts).
  try {
    const { expired, deleted } = sweepResetRequests();
    if (expired || deleted) logger.info({ expired, deleted }, 'password reset: sweep');
  } catch (err) {
    logger.error({ err }, 'password reset: sweep failed');
  }
}, 60 * 60 * 1000);

// Daily: screenshots of feedback closed 90+ days ago, and stray files.
// Also a minute after startup, so frequent restarts don't starve it.
function runFeedbackSweep(): void {
  try {
    sweepFeedbackFiles();
  } catch (err) {
    logger.error({ err }, 'feedback: screenshot sweep failed');
  }
}
const feedbackSweepStart = setTimeout(runFeedbackSweep, 60 * 1000);
const feedbackSweepInterval = setInterval(runFeedbackSweep, 24 * 60 * 60 * 1000);

// Daily, and a little after startup: files of product pictures no item uses.
function runPictureSweep(): void {
  try {
    sweepPictures();
  } catch (err) {
    logger.error({ err }, 'pictures: clean-up failed');
  }
}
const pictureSweepStart = setTimeout(runPictureSweep, 90 * 1000);
const pictureSweepInterval = setInterval(runPictureSweep, 24 * 60 * 60 * 1000);

// Daily, and a little after startup: what is left of adds by other apps whose item is long gone.
function runAppAddsSweep(): void {
  try {
    const deleted = sweepAppAdds();
    if (deleted) logger.info({ deleted }, 'app key: old adds deleted');
  } catch (err) {
    logger.error({ err }, 'app key: clean-up failed');
  }
}
const appAddsSweepStart = setTimeout(runAppAddsSweep, 120 * 1000);
const appAddsSweepInterval = setInterval(runAppAddsSweep, 24 * 60 * 60 * 1000);

// Graceful shutdown
function shutdown() {
  logger.info('Shutting down...');
  stopScheduler();
  stopAllGoes();
  stopBackfillCron();
  stopDigestCron();
  clearInterval(cleanupInterval);
  clearTimeout(feedbackSweepStart);
  clearInterval(feedbackSweepInterval);
  clearTimeout(pictureSweepStart);
  clearInterval(pictureSweepInterval);
  clearTimeout(appAddsSweepStart);
  clearInterval(appAddsSweepInterval);
  const picturesStopped = stopPictures();
  server.close(() => {
    // Let an email batch mid-send finish marking itself sent before the DB
    // closes; otherwise startup recovery would send it a second time. The
    // same for alerts a create or seller add sent after its reply: their
    // cooldown rows must land, or the next check sends them again.
    closeBrowser().then(() => Promise.all([waitForEmailOutboxIdle(), waitForBackgroundAlerts(), picturesStopped])).then(() => {
      closeDb();
      logger.info('Shutdown complete');
      process.exit(0);
    });
  });
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
