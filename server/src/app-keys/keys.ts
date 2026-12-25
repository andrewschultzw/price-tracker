import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { getDb } from '../db/connection.js';
import { ownerCheckHold } from '../db/queries.js';

/**
 * App keys: a user makes one so that another app can add items for them. The
 * items it adds are private for life (db/private-items.ts). A key is `ptak_`
 * + 32 random bytes (base64url), good for a year. Only its sha256 is stored;
 * the plain key is handed out once, by createAppKey. It never acts as its
 * user: only the routes made for it read it (auth/appKey.ts).
 *
 * A key is revoked, never deleted: its items keep pointing at it. Its name
 * is the user's own text: only they see it, never a log or an alert.
 */

export const MAX_ACTIVE_APP_KEYS = 3;
export const APP_KEY_NAME_MAX = 40;
export const APP_KEY_DAYS = 365;
const KEY_PREFIX = 'ptak_';
const PREFIX_CHARS = 9;
const TOUCH_EVERY_MS = 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface AppKeySummary {
  id: number;
  name: string;
  /** The key's first characters, to tell keys apart. */
  prefix: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

/** What a matched key gives the request: no name, so none can reach a log. */
export interface AppKeyRef { id: number; userId: number }

const SUMMARY = 'id, name, prefix, created_at, expires_at, last_used_at, revoked_at';
const hashOf = (key: string): string => createHash('sha256').update(key).digest('hex');

export type CreatedAppKey = { ok: true; key: string; summary: AppKeySummary } | { ok: false; reason: 'limit' };

/** Make a key, unless the user has MAX_ACTIVE_APP_KEYS that still work. The plain key is in the result only. */
export function createAppKey(userId: number, name: string, now: number = Date.now()): CreatedAppKey {
  const db = getDb();
  return db.transaction((): CreatedAppKey => {
    const active = db.prepare('SELECT COUNT(*) FROM app_keys WHERE user_id = ? AND revoked_at IS NULL AND expires_at > ?')
      .pluck().get(userId, new Date(now).toISOString()) as number;
    if (active >= MAX_ACTIVE_APP_KEYS) return { ok: false, reason: 'limit' };
    const key = KEY_PREFIX + randomBytes(32).toString('base64url');
    const id = db.prepare(
      'INSERT INTO app_keys (user_id, name, key_hash, prefix, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      userId, name, hashOf(key), key.slice(0, PREFIX_CHARS),
      new Date(now).toISOString(), new Date(now + APP_KEY_DAYS * DAY_MS).toISOString(),
    ).lastInsertRowid;
    return { ok: true, key, summary: db.prepare(`SELECT ${SUMMARY} FROM app_keys WHERE id = ?`).get(id) as AppKeySummary };
  })();
}

/** The user's keys, those not revoked first, newest first. Never the hash. */
export function listAppKeys(userId: number): AppKeySummary[] {
  return getDb().prepare(
    `SELECT ${SUMMARY} FROM app_keys WHERE user_id = ? ORDER BY revoked_at IS NOT NULL, id DESC`,
  ).all(userId) as AppKeySummary[];
}

/**
 * Revoke one of the user's keys; undefined when it isn't theirs. `changed` is
 * false when it was revoked before: it keeps that time.
 */
export function revokeAppKey(id: number, userId: number, now: number = Date.now()): { key: AppKeySummary; changed: boolean } | undefined {
  const db = getDb();
  const { changes } = db.prepare('UPDATE app_keys SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
    .run(new Date(now).toISOString(), id, userId);
  const key = db.prepare(`SELECT ${SUMMARY} FROM app_keys WHERE id = ? AND user_id = ?`).get(id, userId) as AppKeySummary | undefined;
  return key && { key, changed: changes > 0 };
}

/** Why a presented key doesn't work, for the log only: the caller hears the same for each. */
export type AppKeyRefusal = 'unknown' | 'revoked' | 'expired' | 'account';

/**
 * The key a presented one matches, if it works now: not revoked or expired,
 * and its account neither turned off, paused nor waiting for a new password.
 * Looked up by hash, then the hashes compared in constant time.
 */
export function findWorkingAppKey(presented: string, now: number = Date.now()): AppKeyRef | { refused: AppKeyRefusal; id?: number } {
  const hash = hashOf(presented);
  const row = getDb().prepare(`
    SELECT k.id, k.user_id, k.key_hash, k.expires_at, k.revoked_at, u.must_change_password
      FROM app_keys k JOIN users u ON u.id = k.user_id WHERE k.key_hash = ?
  `).get(hash) as {
    id: number; user_id: number; key_hash: string; expires_at: string; revoked_at: string | null; must_change_password: number;
  } | undefined;
  if (!row || !timingSafeEqual(Buffer.from(row.key_hash, 'hex'), Buffer.from(hash, 'hex'))) return { refused: 'unknown' };
  if (row.revoked_at !== null) return { refused: 'revoked', id: row.id };
  if (row.expires_at <= new Date(now).toISOString()) return { refused: 'expired', id: row.id };
  if (ownerCheckHold(row.user_id) !== null || row.must_change_password) return { refused: 'account', id: row.id };
  return { id: row.id, userId: row.user_id };
}

/** Whether a key that was let in still works: asked again after something was waited for. */
export function appKeyWorks(id: number, now: number = Date.now()): boolean {
  const row = getDb().prepare(`
    SELECT k.user_id, u.must_change_password FROM app_keys k JOIN users u ON u.id = k.user_id
     WHERE k.id = ? AND k.revoked_at IS NULL AND k.expires_at > ?
  `).get(id, new Date(now).toISOString()) as { user_id: number; must_change_password: number } | undefined;
  return !!row && !row.must_change_password && ownerCheckHold(row.user_id) === null;
}

/** When a key stops working. */
export function appKeyEnds(id: number): string {
  return getDb().prepare('SELECT expires_at FROM app_keys WHERE id = ?').pluck().get(id) as string;
}

/** The name its owner gave the key that added this item, for the owner alone. */
export function addedBy(item: { app_key_id?: number | null }): string | null {
  if (item.app_key_id == null) return null;
  return (getDb().prepare('SELECT name FROM app_keys WHERE id = ?').pluck().get(item.app_key_id) as string | undefined) ?? null;
}

/** Note a key's use, at most once a minute. */
export function touchAppKey(id: number, now: number = Date.now()): void {
  getDb().prepare('UPDATE app_keys SET last_used_at = ? WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)')
    .run(new Date(now).toISOString(), id, new Date(now - TOUCH_EVERY_MS).toISOString());
}
