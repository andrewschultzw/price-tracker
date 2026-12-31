import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { randomBytes } from 'crypto';
import cron, { type ScheduledTask } from 'node-cron';
import { _setDbForTesting } from '../db/connection.js';
import { initializeSchema } from '../db/schema.js';
import { initSettingsCrypto } from '../crypto/settings-crypto.js';
import { startBackfillCron, stopBackfillCron } from '../ai/backfill-cron.js';
import { startDigestCron, stopDigestCron } from '../digest/cron.js';
import { startScheduler, stopScheduler } from '../scheduler/cron.js';
import { logger } from '../logger.js';
import { scheduleJob } from './scheduled-job.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const realSchedule = cron.schedule;
const homeZone = process.env.TZ;
let ownTask: ScheduledTask | null = null;

beforeEach(() => {
  // Before any job is made: node-cron keeps the first zone it sees. One whose clocks change.
  process.env.TZ = 'America/Chicago';
  vi.useFakeTimers();
  vi.spyOn(logger, 'warn').mockImplementation(() => {});
  vi.spyOn(logger, 'error').mockImplementation(() => {});
});

afterEach(() => {
  void ownTask?.stop();
  ownTask = null;
  vi.useRealTimers();
  vi.restoreAllMocks();
  if (homeZone === undefined) delete process.env.TZ;
  else process.env.TZ = homeZone;
});

describe("the app's scheduled jobs", () => {
  /** When each of the app's jobs ran: its real times, with the work itself left out. */
  let runs: Record<string, number[]>;

  function startAll(): void {
    runs = {};
    vi.spyOn(cron, 'schedule').mockImplementation((expression, _work, options) => {
      runs[expression] = [];
      return realSchedule(expression, () => { runs[expression].push(Date.now()); }, options);
    });
    startScheduler();
    startBackfillCron();
    startDigestCron();
  }
  function stopAll(): void {
    stopScheduler();
    stopBackfillCron();
    stopDigestCron();
  }

  beforeEach(() => {
    initSettingsCrypto(randomBytes(32).toString('hex'));
    _setDbForTesting(new Database(':memory:'));
    initializeSchema();
  });
  afterEach(() => {
    stopAll();
    _setDbForTesting(null);
  });

  it('are three: every minute, minute 7 of every hour, and 3:00 at night', () => {
    startAll();
    const registered = vi.mocked(cron.schedule).mock.calls.map(([expression, , options]) => [expression, options?.timezone]);
    // The nightly job keeps the server's own time.
    expect(registered).toEqual([['* * * * *', 'UTC'], ['0 3 * * *', undefined], ['7 * * * *', 'UTC']]);
  });

  it.each([
    ['go forward', '2027-03-13T12:00:30Z', ['2027-03-14T08:00:00.000Z', '2027-03-15T08:00:00.000Z']],
    ['go back', '2027-11-06T12:00:30Z', ['2027-11-07T09:00:00.000Z', '2027-11-08T09:00:00.000Z']],
  ])('miss nothing and repeat nothing when the clocks %s', async (_, from, nights) => {
    vi.setSystemTime(new Date(from));
    startAll();
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    const gaps = (times: number[]) => new Set(times.slice(1).map((t, i) => t - times[i]));
    expect(runs['* * * * *']).toHaveLength(48 * 60);
    expect(gaps(runs['* * * * *'])).toEqual(new Set([MINUTE]));
    expect(runs['7 * * * *']).toHaveLength(48);
    expect(gaps(runs['7 * * * *'])).toEqual(new Set([HOUR]));
    expect(runs['0 3 * * *'].map(t => new Date(t).toISOString())).toEqual(nights);
  });

  it('start by themselves and no longer run once stopped', async () => {
    vi.setSystemTime(new Date('2027-01-05T10:00:30Z'));
    startAll();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(runs['* * * * *']).toHaveLength(10);
    expect(runs['7 * * * *']).toHaveLength(1);
    stopAll();
    await vi.advanceTimersByTimeAsync(48 * HOUR);
    expect(runs['* * * * *']).toHaveLength(10);
    expect(runs['7 * * * *']).toHaveLength(1);
    expect(runs['0 3 * * *']).toHaveLength(0);
  });
});

describe("the app's jobs, late or failing", () => {
  afterEach(() => {
    stopDigestCron();
    _setDbForTesting(null);
  });

  it.each([
    ['the hourly one, 5 minutes', startDigestCron, stopDigestCron, '2027-01-05T10:06:30Z', 5 * MINUTE],
    ['the nightly one, 40 minutes', startBackfillCron, stopBackfillCron, '2027-01-05T08:59:30Z', 40 * MINUTE],
  ])('%s: the run still comes when the clock was set forward past its time', async (_, startJob, stopJob, from, step) => {
    vi.setSystemTime(new Date(from));
    const ran = vi.fn();
    vi.spyOn(cron, 'schedule').mockImplementation((expression, _work, options) => realSchedule(expression, ran, options));
    startJob();
    vi.setSystemTime(Date.now() + step);
    await vi.advanceTimersByTimeAsync(MINUTE);
    stopJob();
    expect(ran).toHaveBeenCalledTimes(1);
    expect(logger.warn).not.toHaveBeenCalled();
  });

  it("the digest's check that can't read the users is logged, not left unhandled", async () => {
    // No tables: its first query throws.
    _setDbForTesting(new Database(':memory:'));
    vi.setSystemTime(new Date('2027-01-05T10:06:30Z'));
    startDigestCron();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(logger.error).toHaveBeenCalledTimes(1);
    expect(logger.error).toHaveBeenCalledWith(
      { job: 'weekly digest', err: expect.objectContaining({ message: expect.stringContaining('no such table') }) }, 'Scheduled job failed');
  });
});

describe('scheduleJob', () => {
  const start = (work: () => unknown) => {
    vi.setSystemTime(new Date('2027-01-05T10:00:30Z'));
    ownTask = scheduleJob('made-up job', '* * * * *', work);
  };

  it.each([
    ['throws', () => { throw new Error('made-up fault'); }],
    ['is rejected', () => Promise.reject(new Error('made-up fault'))],
    ['is rejected with no Error', () => Promise.reject({ message: 'made-up fault' })],
  ])('a run that %s is logged with the job and the error, and the next run comes', async (_, fault) => {
    const work = vi.fn(fault);
    start(work);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(work).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledWith(
      { job: 'made-up job', err: expect.objectContaining({ message: 'made-up fault' }) }, 'Scheduled job failed');
  });

  it('a run missed while the server was busy is logged, and the next one comes', async () => {
    const work = vi.fn();
    start(work);
    await vi.advanceTimersByTimeAsync(29_000);
    // Busy: the clock moves on by 30 s, and no timer could run meanwhile.
    vi.setSystemTime(Date.now() + 30_000);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(work).not.toHaveBeenCalled();
    expect(logger.warn).toHaveBeenCalledTimes(1);
    expect(logger.warn).toHaveBeenCalledWith({ job: 'made-up job' }, expect.stringContaining('missed execution'));
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(work).toHaveBeenCalledTimes(1);
  });

  it('a run starts even while the last one still goes on', async () => {
    const work = vi.fn(() => new Promise(() => {}));
    start(work);
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(work).toHaveBeenCalledTimes(3);
  });
});
