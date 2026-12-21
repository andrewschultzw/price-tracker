import pino, { type DestinationStream } from 'pino';
import { config } from './config.js';
import { logUrl, redactUrls } from './lib/log-url.js';

/**
 * Error fields that can hold what a client sent. body-parser puts the raw
 * request text in `body` when it can't parse it; Node's ERR_INVALID_URL
 * puts the whole URL (which can carry a token) in `input`.
 */
const DROPPED_FIELDS = ['body', 'input'];
const MAX_DEPTH = 5;

/**
 * Field names that hold a secret (credentials, cookies, keys), compared in
 * lower case with "-" and "_" taken out: a value under one of them is
 * logged as "[redacted]". Also any name ending in token, secret or password
 * (resetToken, client_secret, newPassword).
 */
const SECRET_FIELDS = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'setcookie', 'apikey', 'xapikey', 'agentkey', 'xagentkey',
  'sessionid', 'privatekey', 'credentials', 'passwd',
]);

export function isSecretField(name: string): boolean {
  const k = name.toLowerCase().replace(/[-_]/g, '');
  return SECRET_FIELDS.has(k) || /(token|secret|password)$/.test(k);
}

/**
 * Binary data (a Buffer, a typed array, an ArrayBuffer) as its size: its
 * contents can be anything, and a Buffer's toJSON lists every byte.
 * Undefined for anything else.
 */
function binarySize(value: object): string | undefined {
  if (ArrayBuffer.isView(value)) return `[${value.constructor?.name ?? 'binary'} ${value.byteLength} bytes]`;
  if (value instanceof ArrayBuffer) return `[ArrayBuffer ${value.byteLength} bytes]`;
  return undefined;
}

/**
 * A copy of a serialized error with DROPPED_FIELDS removed and fields named
 * as secrets (isSecretField) redacted at every level, and every URL in its
 * text (message, stack, causes, Playwright's call log) cut to scheme, host
 * and path.
 * A value with its own toJSON (a Date, URL, Buffer) is kept as is, so it
 * logs as before; every other object logs as its own enumerable fields,
 * which is exactly what gets walked. Past MAX_DEPTH such an object is
 * replaced rather than logged unchecked. Caution: some HTTP clients' errors
 * (e.g. axios's AxiosError) have a toJSON that emits the request body and
 * headers; if one is ever added, its errors need handling here.
 */
function scrub(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return redactUrls(value);
  if (value instanceof URL) return logUrl(value.href);
  if (!value || typeof value !== 'object') return value;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  if (depth > MAX_DEPTH) return '[too deep to log]';
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (DROPPED_FIELDS.includes(key)) continue;
    out[key] = isSecretField(key) ? '[redacted]' : scrub(v, depth + 1);
  }
  return out;
}

/**
 * Any value, made safe to log as errors are: for what isn't an Error (an
 * object a promise was rejected with, say). An Error anywhere inside goes
 * through errSerializer, so its message and stack survive (they aren't
 * enumerable, so a plain copy would lose them). A value with its own
 * toJSON is logged as what toJSON returns, scrubbed in turn. A Map or Set
 * logs as its entries. DROPPED_FIELDS are dropped, SECRET_FIELDS redacted,
 * binary data logged as its size and URLs reduced, at every level.
 * Never throws: what can't be read is logged as "[unreadable]", at the
 * smallest level it can be (a field, else the value).
 */
export function scrubValue(value: unknown, depth = 0): unknown {
  try {
    return scrubAny(value, depth);
  } catch {
    // E.g. a Proxy whose every trap throws: nothing of it can be read.
    return '[unreadable]';
  }
}

function scrubAny(value: unknown, depth: number): unknown {
  if (value instanceof Error) return errSerializer(value);
  if (typeof value === 'string' || value instanceof URL || !value || typeof value !== 'object') return scrub(value);
  const binary = binarySize(value);
  if (binary) return binary;
  if (depth > MAX_DEPTH) return '[too deep to log]';
  const toJSON = (value as { toJSON?: unknown }).toJSON;
  if (typeof toJSON === 'function') {
    let json: unknown;
    let read = true;
    try {
      json = toJSON.call(value);
    } catch {
      // A toJSON that throws: log the value's own fields instead.
      read = false;
    }
    if (read) return scrubValue(json, depth + 1);
  }
  if (value instanceof Map) return scrubValue(Object.fromEntries(value), depth + 1);
  if (value instanceof Set) return scrubValue([...value], depth + 1);
  if (Array.isArray(value)) return value.map((v) => scrubValue(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    if (DROPPED_FIELDS.includes(key)) continue;
    if (isSecretField(key)) {
      out[key] = '[redacted]';
      continue;
    }
    try {
      out[key] = scrubValue((value as Record<string, unknown>)[key], depth + 1);
    } catch {
      // A getter that throws loses only its own field, not the rest.
      out[key] = '[unreadable]';
    }
  }
  return out;
}

/** True if the error, or any cause or aggregated error under it, is a body-parser parse failure. */
function hasParseFailure(err: unknown, depth = 0): boolean {
  if (!err || typeof err !== 'object' || depth > MAX_DEPTH) return false;
  const e = err as { type?: unknown; cause?: unknown; errors?: unknown };
  if (e.type === 'entity.parse.failed') return true;
  if (hasParseFailure(e.cause, depth + 1)) return true;
  return Array.isArray(e.errors) && e.errors.some((x) => hasParseFailure(x, depth + 1));
}

/**
 * The `err` serializer for every log line: pino's standard one, minus
 * anything that can hold what a client sent.
 *
 * - `body` and `input` are dropped at every level (causes, aggregated
 *   errors). The caller's object is never changed.
 * - body-parser's `type` (e.g. `entity.parse.failed`, `entity.too.large`) is
 *   kept as `bodyParserType`, since pino's `type` is the constructor name.
 * - If a body-parser parse failure is anywhere in the chain, the message
 *   and stack are replaced and the cause chain dropped: JSON.parse's message
 *   quotes a snippet of the input, and pino folds cause messages into the
 *   outer message and stack.
 */
export function errSerializer(err: unknown): unknown {
  // Many sites log `err: err.message`, a plain string.
  if (typeof err === 'string') return redactUrls(err);
  const serialized = pino.stdSerializers.err(err as Error) as unknown;
  if (!serialized || typeof serialized !== 'object') return serialized;
  const out = scrub(serialized) as Record<string, unknown>;
  const kind = (err as { type?: unknown } | null)?.type;
  if (typeof kind === 'string' && kind !== out.type) out.bodyParserType = kind;
  if (hasParseFailure(err)) {
    out.message = 'Request body is not valid JSON';
    delete out.stack;
    delete out.cause;
    delete out.aggregateErrors;
  }
  return out;
}

/** The app's logger options; a destination can be given for tests. */
export function createLogger(destination?: DestinationStream): pino.Logger {
  const options: pino.LoggerOptions = {
    level: config.nodeEnv === 'development' ? 'debug' : 'info',
    // Store URLs (user-supplied, so they can carry userinfo, session or
    // affiliate ids) log as scheme, host and path only. The contract: pass a
    // store URL as a top-level `url`, `sellerUrl` or `normalizedUrl` field,
    // or inside an error. A nested field or another name is logged as is.
    serializers: {
      err: errSerializer,
      url: logUrl,
      sellerUrl: logUrl,
      normalizedUrl: logUrl,
      stack: (s: unknown) => (typeof s === 'string' ? redactUrls(s) : s),
      // A tracker's name is the user's own label (it can hold private
      // notes): log the tracker id. This only drops a top-level field
      // called trackerName; a name passed under any other key is logged.
      trackerName: () => undefined,
    },
    hooks: {
      // With no message, pino uses the error's own message as `msg`, past
      // the serializers. Give it the cut one. Never throws: a log call
      // must not turn a handled failure into an unhandled one.
      // Not covered, by design: a message string the caller wrote, and
      // printf arguments. The first-boot setup link is logged that way.
      logMethod(args, method) {
        const first = args[0] as { message?: unknown; stack?: unknown; err?: { message?: unknown } } | null;
        const noMessage = args.slice(1).every((a) => a === undefined);
        if (noMessage && first && typeof first === 'object') {
          const errorLike = first instanceof Error || typeof first.stack === 'string';
          const message = errorLike
            ? first.message
            : first.err && typeof first.err === 'object' ? first.err.message : undefined;
          if (typeof message === 'string') return method.apply(this, [args[0], redactUrls(message)]);
        }
        return method.apply(this, args);
      },
    },
    transport: !destination && config.nodeEnv === 'development'
      ? { target: 'pino-pretty', options: { colorize: true } }
      : undefined,
  };
  return destination ? pino(options, destination) : pino(options);
}

export const logger = createLogger();
