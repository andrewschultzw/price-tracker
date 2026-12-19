import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { logger } from '../logger.js';
import { loggablePath } from './log-path.js';

// TODO(debt): async handlers in routes/auth.ts, browser-box.ts, favicon.ts
// and trackers.ts /:id/check aren't wrapped yet (tasks/todo.md).
/**
 * Express 4 doesn't catch a rejected promise from an async handler: route
 * it to the error handler instead of an unhandled rejection and a request
 * that never answers.
 */
export function asyncRoute(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>,
): RequestHandler {
  return (req, res, next) => {
    fn(req, res, next).catch(next);
  };
}

const CLIENT_MESSAGES: Record<number, string> = {
  413: 'That request is too large.',
};

/**
 * The last handler on the app. Whatever went wrong, the client gets a
 * generic message and never a stack, path or library text; the log gets
 * the full error under `err`, minus anything holding what the client sent
 * (the logger's err serializer drops request bodies). A 4xx from a library
 * (body-parser's bad JSON or size limit) keeps its status.
 */
export function appErrorHandler(err: unknown, req: Request, res: Response, next: NextFunction): void {
  const raw = (err as { status?: unknown; statusCode?: unknown } | null) ?? {};
  const given = typeof raw.status === 'number' ? raw.status : raw.statusCode;
  const status = typeof given === 'number' && given >= 400 && given < 500 ? given : 500;
  // TODO(debt): body-parser's JSON SyntaxError carries the raw request body
  // (err.body), so a malformed login or register body logs the password.
  // Drop `body` from logged errors (tasks/todo.md).
  const fields = { err, method: req.method, path: loggablePath(req), userId: req.user?.userId, status };
  if (status >= 500) logger.error(fields, 'Request failed');
  else logger.warn(fields, 'Request rejected');
  // Already streaming a response: let Express end the connection.
  if (res.headersSent) {
    next(err);
    return;
  }
  const message = status >= 500
    ? 'Something went wrong. Please try again.'
    : CLIENT_MESSAGES[status] ?? 'The request could not be processed.';
  res.status(status).json({ error: message });
}
