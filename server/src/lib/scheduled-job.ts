import cron, { type Logger, type ScheduledTask } from 'node-cron';
import { logger } from '../logger.js';

/**
 * node-cron's own messages (a failed run, a missed one) in the app's log, with
 * the job's name. What a failed run threw goes under `err`, whatever it is, so
 * the log's serializer takes secrets and URLs out of it.
 */
function logFor(job: string): Logger {
  return {
    info: message => logger.info({ job }, message),
    warn: message => logger.warn({ job }, message),
    error: (message, err) => logger.error({ job, err: err ?? message }, 'Scheduled job failed'),
    debug: (message, err) => logger.debug({ job, err: err ?? message }, 'Scheduled job'),
  };
}

interface When {
  /**
   * Without it, the server's own time zone. A job that runs every hour or more
   * often needs 'UTC': node-cron 4 skips the hour that comes twice when the
   * clocks go back.
   */
  timezone?: 'UTC';
  /**
   * How late a run may still start (when the server was busy, or its clock was
   * set forward) before it is left out. Without it, about two seconds: too
   * little for a job whose next run is far away.
   */
  lateByMs?: number;
}

/** Runs `work` at the times of a cron expression, from now until the returned task is stopped. */
export function scheduleJob(job: string, expression: string, work: () => unknown, { timezone, lateByMs }: When = {}): ScheduledTask {
  return cron.schedule(expression, () => work(), {
    logger: logFor(job),
    ...(timezone && { timezone }),
    ...(lateByMs !== undefined && { missedExecutionTolerance: lateByMs }),
  });
}
