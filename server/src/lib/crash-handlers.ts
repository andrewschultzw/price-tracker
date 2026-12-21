import { AsyncLocalStorage } from 'node:async_hooks';
import { inspect } from 'node:util';
import type { RequestHandler } from 'express';
import pino, { type Logger } from 'pino';
import { createLogger, scrubValue } from '../logger.js';
import { loggablePath } from './log-path.js';
import { redactUrls } from './log-url.js';

type RequestContext = { method: string; path: string; finished: boolean };

const requestContext = new AsyncLocalStorage<RequestContext>();

/**
 * The first middleware on the app: remembers each request's method and path
 * (capability tokens redacted), so a crash during it can name the route.
 * Every async route goes through asyncRoute, so this is for what slips past.
 *
 * The context also follows timers, queues and sockets that the request
 * started, and those can run long after it ends (a shared PQueue, a delayed
 * rescrape). So once the response has closed the request is marked finished,
 * and a crash after that names no route rather than a wrong one.
 */
export const rememberRequest: RequestHandler = (req, res, next) => {
  const context: RequestContext = { method: req.method, path: loggablePath(req), finished: false };
  res.on('close', () => { context.finished = true; });
  requestContext.run(context, next);
};

/** How long a crash waits for its logger to flush before exiting anyway. */
const FLUSH_WAIT_MS = 1000;

const CRASH_MESSAGE = 'process crashed; exiting so systemd restarts it';

/**
 * The crash logger: the app's logger options (serializers, URL reduction),
 * writing each line to the file descriptor (stdout by default) before the
 * call returns. The app's own logger writes asynchronously, so a line it
 * was given just before exit could still be in flight.
 */
export function createCrashLogger(fd = 1): Logger {
  return createLogger(pino.destination({ dest: fd, sync: true }));
}

/**
 * Fail fast, loudly: an unhandled rejection or an uncaught exception is
 * logged at fatal, with the request it happened in when there was one, and
 * the process exits 1, as Node would on its own, so systemd
 * (Restart=on-failure) starts it again. It never carries on in a state
 * nobody checked. With the default crash logger the fatal line is written
 * before the handler goes on; the flush and its backstop are for a logger
 * that buffers.
 */
export function installCrashHandlers(
  logger: Logger = createCrashLogger(),
  exit: (code: number) => void = code => process.exit(code),
): void {
  const crash = crashHandler(logger, exit);
  process.on('unhandledRejection', crash('unhandledRejection'));
  process.on('uncaughtException', crash('uncaughtException'));
}

/**
 * A crash's cause as text, for a non-Error reason or when the logger can't
 * serialize it. Scrubbed as the logger scrubs an error: URLs reduced,
 * `body` and `input` fields (what a client sent) dropped, fields named as
 * secrets (authorization, cookie, ...token) redacted, and binary data
 * logged as its size (scrubValue). Never throws.
 */
function describeCause(err: unknown): string {
  try {
    return redactUrls(err instanceof Error ? String(err.stack ?? err) : inspect(scrubValue(err), { depth: 4 }));
  } catch {
    return '[a value that cannot be printed]';
  }
}

/** The handlers installCrashHandlers registers (exported for tests). */
export function crashHandler(logger: Logger, exit: (code: number) => void) {
  let exiting = false;
  return (kind: 'unhandledRejection' | 'uncaughtException') =>
    (err: unknown, origin?: unknown): void => {
      const request = requestContext.getStore();
      const open = request && !request.finished ? request : undefined;
      try {
        logger.fatal(
          {
            // A rejection with a non-Error reason (even undefined) still says what it was.
            ...(err instanceof Error ? { err } : { reason: describeCause(err) }),
            kind,
            ...(typeof origin === 'string' && origin !== kind ? { origin } : {}),
            method: open?.method ?? null,
            path: open?.path ?? null,
          },
          CRASH_MESSAGE,
        );
      } catch (logErr) {
        // The error itself broke the logger (say, a getter that throws): print
        // both plainly, so the original cause is never lost, and still exit.
        console.error(`${CRASH_MESSAGE} (${kind}):`, describeCause(err));
        console.error('the crash log line itself failed:', describeCause(logErr));
      }
      if (exiting) return;
      exiting = true;
      const backstop = setTimeout(() => exit(1), FLUSH_WAIT_MS);
      logger.flush(() => {
        clearTimeout(backstop);
        exit(1);
      });
    };
}
