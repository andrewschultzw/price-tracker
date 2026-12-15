import { createHash, randomBytes, timingSafeEqual } from 'crypto';
import { getDb } from '../db/connection.js';

/**
 * Keys for the feedback agent API (feedback design §6–7). A key is
 * `ptfa_` + 32 random bytes (base64url). Only its sha256 is stored; the
 * plain key is handed out once, by createAgentKey. A key has no user: it
 * never acts as one, and only the agent routes read it.
 */

export const MAX_ACTIVE_AGENT_KEYS = 3;
const KEY_PREFIX = 'ptfa_';
const PREFIX_CHARS = 8;
const TOUCH_EVERY_MS = 60 * 1000;

export interface AgentKeySummary {
  id: number;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface AgentKeyRef { id: number; prefix: string }

export function hashAgentKey(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

/** The part of a key that may be shown and logged. */
export function agentKeyPrefix(key: string): string {
  return key.slice(0, PREFIX_CHARS);
}

export type CreatedAgentKey = { ok: true; id: number; prefix: string; key: string } | { ok: false; reason: 'limit' };

/** Make a key, unless MAX_ACTIVE_AGENT_KEYS are already active. The plain key is in the result only. */
export function createAgentKey(adminId: number, nowIso: string = new Date().toISOString()): CreatedAgentKey {
  const db = getDb();
  return db.transaction((): CreatedAgentKey => {
    const active = (db.prepare('SELECT COUNT(*) AS n FROM feedback_agent_keys WHERE revoked_at IS NULL').get() as { n: number }).n;
    if (active >= MAX_ACTIVE_AGENT_KEYS) return { ok: false, reason: 'limit' };
    const key = KEY_PREFIX + randomBytes(32).toString('base64url');
    const prefix = agentKeyPrefix(key);
    const id = Number(db.prepare(
      'INSERT INTO feedback_agent_keys (key_hash, prefix, created_at, created_by) VALUES (?, ?, ?, ?)',
    ).run(hashAgentKey(key), prefix, nowIso, adminId).lastInsertRowid);
    return { ok: true, id, prefix, key };
  })();
}

/** Every key, active first, newest first. Never the hash. */
export function listAgentKeys(): AgentKeySummary[] {
  return getDb().prepare(
    `SELECT id, prefix, created_at, last_used_at, revoked_at FROM feedback_agent_keys
      ORDER BY revoked_at IS NOT NULL, id DESC`,
  ).all() as AgentKeySummary[];
}

/** Revoke a key. Revoking a revoked key keeps its first revocation time. */
export function revokeAgentKey(id: number, nowIso: string = new Date().toISOString()): AgentKeySummary | undefined {
  const db = getDb();
  db.prepare('UPDATE feedback_agent_keys SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL').run(nowIso, id);
  return db.prepare(
    'SELECT id, prefix, created_at, last_used_at, revoked_at FROM feedback_agent_keys WHERE id = ?',
  ).get(id) as AgentKeySummary | undefined;
}

/**
 * The active key a presented key matches, if any. Looked up by hash, then
 * the hashes compared in constant time.
 */
export function findActiveAgentKey(presented: string): AgentKeyRef | undefined {
  const hash = hashAgentKey(presented);
  const row = getDb().prepare(
    'SELECT id, prefix, key_hash FROM feedback_agent_keys WHERE key_hash = ? AND revoked_at IS NULL',
  ).get(hash) as { id: number; prefix: string; key_hash: string } | undefined;
  if (!row) return undefined;
  const a = Buffer.from(row.key_hash, 'hex');
  const b = Buffer.from(hash, 'hex');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  return { id: row.id, prefix: row.prefix };
}

/** Note a key's use, at most once a minute. */
export function touchAgentKey(id: number, now: number = Date.now()): void {
  getDb().prepare(
    `UPDATE feedback_agent_keys SET last_used_at = ?
      WHERE id = ? AND (last_used_at IS NULL OR last_used_at <= ?)`,
  ).run(new Date(now).toISOString(), id, new Date(now - TOUCH_EVERY_MS).toISOString());
}
