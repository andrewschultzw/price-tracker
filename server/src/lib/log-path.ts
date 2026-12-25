import type { Request } from 'express';

/**
 * Paths whose next segment is a bearer capability: anyone holding it can
 * act (a buy page's token, a shared wishlist's token, an invite code). A log
 * line must never carry one. The API paths, and the client's page paths
 * the server answers with index.html (client App.tsx: /buy/:token,
 * /wishlist/:token). Password-reset tokens travel in POST bodies, not paths.
 */
const CAPABILITY_PREFIXES = [
  '/api/buy/', '/api/public/wishlist/', '/api/auth/invite-info/',
  '/buy/', '/wishlist/',
  // Not one, but another app's own name for something of its user's.
  '/api/app/items/',
];

/**
 * The request's full path (mount point included, no query string), for a
 * log line, with any capability segment replaced by `[redacted]`. Express
 * routes case-insensitively, so the prefixes match in any case.
 */
export function loggablePath(req: Pick<Request, 'baseUrl' | 'path'>): string {
  // Repeated slashes collapsed first: Express also routes /api/auth//invite-info/x.
  const path = `${req.baseUrl}${req.path}`.replace(/\/{2,}/g, '/');
  const lower = path.toLowerCase();
  for (const prefix of CAPABILITY_PREFIXES) {
    if (!lower.startsWith(prefix)) continue;
    const rest = path.slice(prefix.length).replace(/^[^/]*/, '[redacted]')
      // Nor which wishlist item someone claims: its owner may read the log.
      .replace(/^(\[redacted\]\/claim\/)[^/]+/i, '$1[redacted]');
    return `${path.slice(0, prefix.length)}${rest}`;
  }
  return path;
}
