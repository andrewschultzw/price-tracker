const DAY_MS = 24 * 60 * 60 * 1000;

export const PICTURE_LIMITS = {
  /** Counted as the bytes arrive, whatever length the store states. */
  downloadMaxBytes: 5 * 1024 * 1024,
  /** The whole fetch, every redirect included. */
  downloadTimeoutMs: 10_000,
  maxRedirects: 3,
  addressMaxLength: 2048,
  /** Decoded pixels; also stops decompression bombs. */
  maxInputPixels: 25_000_000,
  /** Passes a JPEG is written in. A real one has about ten; each costs a walk over the whole image. */
  maxJpegScans: 100,
  decodeTimeoutSeconds: 10,
  /** Smaller on either side is a tracking dot or a placeholder. */
  minEdge: 50,
  /** What we keep: longest edge, and size on disk. */
  outputMaxEdge: 480,
  outputMaxBytes: 150 * 1024,
  /** All kept pictures together. At this size no new one is fetched. */
  folderMaxBytes: 200 * 1024 * 1024,
  /** A full folder isn't looked at again for this long. */
  fullPauseMs: 10 * 60 * 1000,
  /** A picture is fetched again after this. */
  refreshMs: 30 * DAY_MS,
  /** After the first, the second and every later failure in a row. */
  retryMs: [1 * DAY_MS, 7 * DAY_MS, 30 * DAY_MS],
  /** Between two fetches: one at a time over the whole app. */
  gapMs: 2_000,
  /** Stores waiting for their fetch, in all and of one user. One that doesn't fit is offered again at its next check. */
  maxWaiting: 200,
  maxWaitingPerUser: 20,
} as const;
