import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestHandler } from 'express';
import type { Logger } from 'pino';
import { loggablePath } from './log-path.js';

type RequestContext = { method: string; path: string };

const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * The first middleware on the app: remembers each request's method and path
 * (capability tokens redacted), so a crash during it can name the route.
 * Every async route goes through asyncRoute, so this is for what slips past.
 */
export const rememberRequest: RequestHandler = (req, _res, next) => {
  requestContext.run({ method: req.method, path: loggablePath(req) }, next);
};

/** How long a crash waits for its log line to be written before exiting anyway. */
const FLUSH_WAIT_MS = 1000;

/**
 * Fail fast, loudly: an unhandled rejection or an uncaught exception is
 * logged at fatal, with the request it happened in when there was one, and
 * the process exits 1, as Node would on its own, so systemd
 * (Restart=on-failure) starts it again. It never carries on in a state
 * nobody checked.
 */
export function installCrashHandlers(
  logger: Logger,
  exit: (code: number) => void = code => process.exit(code),
): void {
  const crash = crashHandler(logger, exit);
  process.on('unhandledRejection', crash('unhandledRejection'));
  process.on('uncaughtException', crash('uncaughtException'));
}

/** The handlers installCrashHandlers registers (exported for tests). */
export function crashHandler(logger: Logger, exit: (code: number) => void) {
  let exiting = false;
  return (kind: 'unhandledRejection' | 'uncaughtException') => (err: unknown): void => {
    const request = requestContext.getStore();
    logger.fatal(
      { err, kind, method: request?.method ?? null, path: request?.path ?? null },
      'process crashed; exiting so systemd restarts it',
    );
    if (exiting) return;
    exiting = true;
    const backstop = setTimeout(() => exit(1), FLUSH_WAIT_MS);
    logger.flush(() => {
      clearTimeout(backstop);
      exit(1);
    });
  };
}
