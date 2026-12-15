/** Feedback limits (approved by Andy, feedback design §13). */
export const FEEDBACK_LIMITS = {
  messageMax: 4000,
  linksMax: 5,
  linkMaxLength: 2048,
  pagePathMax: 200,
  screenshotsMax: 3,
  /** Per screenshot, after base64 decoding. */
  screenshotMaxBytes: 5 * 1024 * 1024,
  /** Whole request body; checked from Content-Length before anything is read. */
  bodyMaxBytes: 12 * 1024 * 1024,
  /** Decoded pixels; also stops decompression bombs. */
  maxInputPixels: 40_000_000,
  /** Re-encoded output: longest edge. */
  outputMaxEdge: 2560,
  /** Accepted submissions per user. */
  perHour: 5,
  perDay: 20,
  /** All attempts per user, refused ones included: bounds the work bad uploads cause. */
  attemptsPerHour: 30,
  /** Total stored screenshot bytes per user. */
  storagePerUserBytes: 50 * 1024 * 1024,
} as const;
