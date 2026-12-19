/**
 * A short grace window for a refresh token that was just rotated.
 *
 * When the access token expires, every request a page has in flight gets a
 * 401 and asks to renew, all with the same refresh cookie: in one tab before
 * the client de-duplicates, and always across tabs, which share the cookie.
 * The first renewal rotates the token; the rest arrive with the old one.
 * Within the window they get a new access token for the same user and
 * session and nothing else: the browser already holds the new refresh
 * token, set by the first renewal.
 *
 * Only a rotation records a token here. A token deleted any other way
 * (logout, an admin password reset or deactivation, the expiry check) is
 * never in this map, and a recorded one only counts while the token that
 * replaced it still exists. So all of those still end the session at once,
 * in every tab. In memory: a restart ends every window, and the map is
 * bounded. Hashes only, never the tokens themselves.
 */

export const REFRESH_GRACE_MS = 30_000;
const MAX_ENTRIES = 1000;
/** How far to follow old -> new -> newer when the newer one was rotated too. */
const MAX_HOPS = 5;

interface Rotation {
  userId: number;
  /** The session both tokens belong to (a rotation keeps it). */
  sessionId: string;
  successorHash: string;
  at: number;
}

const rotated = new Map<string, Rotation>();

function prune(now: number): void {
  // Insertion order is rotation order, so the oldest are first.
  for (const [hash, r] of rotated) {
    if (now - r.at <= REFRESH_GRACE_MS && rotated.size < MAX_ENTRIES) break;
    rotated.delete(hash);
  }
}

/** Record that `oldHash` was rotated to `successorHash` in session `sessionId` of `userId`. */
export function recordRotation(
  oldHash: string, userId: number, sessionId: string, successorHash: string, now: number = Date.now(),
): void {
  prune(now);
  rotated.delete(oldHash);
  rotated.set(oldHash, { userId, sessionId, successorHash, at: now });
}

/** The session a just-rotated token belongs to. */
export interface GraceSession {
  userId: number;
  sessionId: string;
}

/**
 * The session a just-rotated token may still renew in, or null. Null unless
 * `hash` was rotated within the window and the token that replaced it (or,
 * if that was rotated too, its own replacement) still exists, for the same
 * user.
 */
export function graceSessionFor(hash: string, successorExists: (hash: string) => boolean, now: number = Date.now()): GraceSession | null {
  const first = rotated.get(hash);
  if (!first || now - first.at > REFRESH_GRACE_MS || now < first.at) return null;
  let next = first.successorHash;
  for (let hop = 0; hop < MAX_HOPS; hop++) {
    if (successorExists(next)) return { userId: first.userId, sessionId: first.sessionId };
    const r = rotated.get(next);
    if (!r || r.userId !== first.userId) return null;
    next = r.successorHash;
  }
  return null;
}

/**
 * The tokens that replaced `hash` (old -> new -> newer, same user only),
 * for logout. A renewal rotates the token, but its reply can reach the
 * browser after a logout that was sent with the old token; logout ends
 * these too, or that reply's refresh token would keep the session alive.
 * Null unless `hash` was rotated within the window.
 */
export function rotationSuccessors(hash: string, now: number = Date.now()): { userId: number; sessionId: string; hashes: string[] } | null {
  const first = rotated.get(hash);
  if (!first || now - first.at > REFRESH_GRACE_MS || now < first.at) return null;
  const hashes = [first.successorHash];
  for (let hop = 1; hop < MAX_HOPS; hop++) {
    const r = rotated.get(hashes[hashes.length - 1]);
    if (!r || r.userId !== first.userId) break;
    hashes.push(r.successorHash);
  }
  return { userId: first.userId, sessionId: first.sessionId, hashes };
}

export function _resetRefreshGraceForTests(): void {
  rotated.clear();
}

export function _refreshGraceSizeForTests(): number {
  return rotated.size;
}
