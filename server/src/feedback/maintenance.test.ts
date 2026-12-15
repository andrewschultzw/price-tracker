import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { _setDbForTesting, getDb } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto, _resetForTests as resetCrypto } from '../crypto/settings-crypto.js';
import { _setUploadsDirForTests, newFileId, saveFile } from './storage.js';
import { createFeedback } from './queries.js';
import { sweepFeedbackFiles } from './maintenance.js';

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-15T12:00:00Z');
let dir: string;
let userId: number;

beforeEach(() => {
  resetCrypto();
  initSettingsCrypto(randomBytes(32).toString('base64'));
  _setDbForTesting(new Database(':memory:'));
  initializeSchema();
  dir = mkdtempSync(join(tmpdir(), 'feedback-sweep-'));
  _setUploadsDirForTests(dir);
  userId = Number(getDb().prepare(
    `INSERT INTO users (email, password_hash, display_name, role, is_active) VALUES ('u@example.test', 'h', 'U', 'user', 1)`,
  ).run().lastInsertRowid);
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An item with one stored screenshot, moved to `status` at `closedAt`. */
function itemWithShot(status: 'submitted' | 'fixed' | 'not_planned', closedAt?: number): string {
  const fileId = newFileId();
  saveFile(fileId, Buffer.from('webp bytes'));
  const id = createFeedback({ userId, message: 'm', links: [], page_path: null, attachments: [{ file_id: fileId, bytes: 10, width: 1, height: 1 }] });
  if (status !== 'submitted') {
    getDb().prepare('UPDATE feedback SET status = ? WHERE id = ?').run(status, id);
    getDb().prepare(
      `INSERT INTO feedback_events (feedback_id, actor, actor_ref, from_status, to_status, at) VALUES (?, 'admin', '1', 'submitted', ?, ?)`,
    ).run(id, status, new Date(closedAt!).toISOString());
  }
  return fileId;
}

function age(name: string, ms: number): void {
  const t = new Date(NOW - ms);
  utimesSync(join(dir, name), t, t);
}

const attachmentCount = () => (getDb().prepare('SELECT COUNT(*) AS n FROM feedback_attachments').get() as { n: number }).n;

describe('sweepFeedbackFiles', () => {
  it('deletes screenshots of items closed over 90 days ago, keeping the text', async () => {
    const old = itemWithShot('fixed', NOW - 91 * DAY);
    const oldNp = itemWithShot('not_planned', NOW - 120 * DAY);
    const recent = itemWithShot('fixed', NOW - 89 * DAY);
    const open = itemWithShot('submitted');

    expect(sweepFeedbackFiles(NOW)).toEqual({ expired: 2, orphans: 0 });
    expect(readdirSync(dir).sort()).toEqual([`${recent}.webp`, `${open}.webp`].sort());
    expect(attachmentCount()).toBe(2);
    expect(readdirSync(dir)).not.toContain(`${old}.webp`);
    expect(readdirSync(dir)).not.toContain(`${oldNp}.webp`);
    expect(getDb().prepare('SELECT COUNT(*) AS n FROM feedback').get()).toEqual({ n: 4 });
  });

  it('keeps an item reopened after an old close', async () => {
    const fileId = itemWithShot('fixed', NOW - 200 * DAY);
    const { feedback_id } = getDb().prepare('SELECT feedback_id FROM feedback_attachments WHERE file_id = ?').get(fileId) as { feedback_id: number };
    getDb().prepare("UPDATE feedback SET status = 'in_progress' WHERE id = ?").run(feedback_id);
    expect(sweepFeedbackFiles(NOW).expired).toBe(0);
    expect(attachmentCount()).toBe(1);
  });

  it('removes our stray files after an hour, and nothing else', () => {
    const kept = itemWithShot('submitted');
    age(`${kept}.webp`, 5 * DAY);
    const strayOld = newFileId();
    const strayNew = newFileId();
    const tmpOld = newFileId();
    writeFileSync(join(dir, `${strayOld}.webp`), 'x');
    writeFileSync(join(dir, `${strayNew}.webp`), 'x');
    writeFileSync(join(dir, `${tmpOld}.webp.tmp`), 'x');
    writeFileSync(join(dir, 'notes.txt'), 'not ours');
    age(`${strayOld}.webp`, 2 * 60 * 60 * 1000);
    age(`${strayNew}.webp`, 10 * 60 * 1000); // a submission mid-write
    age(`${tmpOld}.webp.tmp`, 2 * 60 * 60 * 1000);
    age('notes.txt', 30 * DAY);

    expect(sweepFeedbackFiles(NOW)).toEqual({ expired: 0, orphans: 2 });
    expect(readdirSync(dir).sort()).toEqual([`${kept}.webp`, `${strayNew}.webp`, 'notes.txt'].sort());
  });

  it('is fine when nothing has been uploaded yet', () => {
    rmSync(dir, { recursive: true, force: true });
    expect(sweepFeedbackFiles(NOW)).toEqual({ expired: 0, orphans: 0 });
  });
});
