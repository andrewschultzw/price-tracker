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
 * At most this many values are read from one value given to scrubValue (a
 * crash reason): each field can be a getter that runs code, and a wide
 * object nested a few levels deep would otherwise mean thousands of reads.
 */
const MAX_VALUES = 1000;

/**
 * Field names that hold a secret (credentials, cookies, keys), compared in
 * lower case with "-" and "_" taken out: a value under one of them is
 * logged as "[redacted]". Also any name ending in token, secret, password,
 * passwordhash, secretkey or privatekey (resetToken, client_secret,
 * newPassword, password_hash, vapidPrivateKey). `pass` is nodemailer's
 * `auth.pass`.
 */
const SECRET_FIELDS = new Set([
  'authorization', 'proxyauthorization', 'cookie', 'cookies', 'setcookie', 'apikey', 'xapikey', 'agentkey', 'xagentkey',
  'sessionid', 'sid', 'privatekey', 'credential', 'credentials', 'passwd', 'pass', 'pwd', 'passphrase', 'jwt', 'bearer',
]);

export function isSecretField(name: string): boolean {
  const k = name.toLowerCase().replace(/[-_]/g, '');
  return SECRET_FIELDS.has(k) || /(token|secret|password|passwordhash|secretkey|privatekey)$/.test(k);
}

/**
 * The logged form of a value under a secret field's name: "[redacted]",
 * except true, false and null, which say only whether there is one
 * (`hasToken: true`), never what it is.
 */
function redacted(value: unknown): unknown {
  return typeof value === 'boolean' || value === null || value === undefined ? value : '[redacted]';
}

/**
 * Node's `rawHeaders` (or `rawTrailers`): names and values in turn (['Authorization', 'Bearer
 * x', 'Host', 'h']). The value after a secret's name is redacted; the rest
 * go through `walk`.
 */
function scrubRawHeaders(list: unknown[], walk: (v: unknown) => unknown, spent: () => boolean = () => false): unknown[] {
  const out: unknown[] = [];
  let name: unknown;
  for (let i = 0; i < list.length; i++) {
    // As for any list: once the budget is spent, the rest aren't read.
    if (spent()) {
      out.push(TOO_MUCH);
      break;
    }
    const v = list[i];
    out.push(i % 2 === 1 && typeof name === 'string' && isSecretField(name) ? redacted(v) : walk(v));
    name = v;
  }
  return out;
}

const isRawHeaders = (key: string, v: unknown): v is unknown[] =>
  (key.toLowerCase() === 'rawheaders' || key.toLowerCase() === 'rawtrailers') && Array.isArray(v);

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
  // A Buffer's toJSON lists every byte: its size instead.
  const binary = binarySize(value);
  if (binary) return binary;
  if (typeof (value as { toJSON?: unknown }).toJSON === 'function') return value;
  if (depth > MAX_DEPTH) return '[too deep to log]';
  if (Array.isArray(value)) return value.map((v) => scrub(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (DROPPED_FIELDS.includes(key)) continue;
    if (isSecretField(key)) out[key] = redacted(v);
    else if (isRawHeaders(key, v)) out[key] = scrubRawHeaders(v, (x) => scrub(x, depth + 2));
    else out[key] = scrub(v, depth + 1);
  }
  return out;
}

/**
 * Any value, made safe to log as errors are: for what isn't an Error (an
 * object a promise was rejected with, say). An Error anywhere inside goes
 * through errSerializer, so its message and stack survive (they aren't
 * enumerable, so a plain copy would lose them). A value with its own
 * toJSON is logged as what toJSON returns, scrubbed in turn (if toJSON
 * throws, the value's own fields). A Map or Set logs as its entries.
 * DROPPED_FIELDS are dropped, SECRET_FIELDS redacted, binary data logged as
 * its size, functions left out and URLs reduced, at every level; at most
 * MAX_VALUES values are read. Never throws: what can't be read is logged as
 * "[unreadable]", at the smallest level it can be (a field, else the value).
 */
export function scrubValue(value: unknown, depth = 0): unknown {
  return walk(value, depth, { left: MAX_VALUES });
}

const TOO_MUCH = '[too much to log]';
/** The key that stands for an object's fields left unread. */
const MORE_FIELDS = '[more fields]';

/** The first `n` items of a Map's entries or a Set, without reading the rest. */
function firstOf<T>(items: Iterable<T>, n: number): T[] {
  const out: T[] = [];
  if (n <= 0) return out;
  for (const item of items) {
    out.push(item);
    if (out.length >= n) break;
  }
  return out;
}

function walk(value: unknown, depth: number, budget: { left: number }): unknown {
  if (budget.left <= 0) return TOO_MUCH;
  budget.left--;
  try {
    return scrubAny(value, depth, budget);
  } catch {
    // E.g. a Proxy whose every trap throws: nothing of it can be read.
    return '[unreadable]';
  }
}

function scrubAny(value: unknown, depth: number, budget: { left: number }): unknown {
  if (value instanceof Error) return errSerializer(value);
  if (typeof value === 'function') return '[function]';
  if (typeof value === 'string' || value instanceof URL || !value || typeof value !== 'object') return scrub(value);
  const binary = binarySize(value);
  if (binary) return binary;
  if (depth > MAX_DEPTH) return '[too deep to log]';
  let toJSON: unknown;
  try {
    toJSON = (value as { toJSON?: unknown }).toJSON;
  } catch {
    // A toJSON getter that throws: the value's own fields, as below.
    toJSON = undefined;
  }
  if (typeof toJSON === 'function') {
    let json: unknown;
    let read = true;
    try {
      json = toJSON.call(value);
    } catch {
      // A toJSON that throws: log the value's own fields instead.
      read = false;
    }
    if (read) return walk(json, depth + 1, budget);
  }
  // A Map or Set is copied only as far as the budget could walk it.
  if (value instanceof Map) return walk(Object.fromEntries(firstOf(value, budget.left + 1)), depth + 1, budget);
  if (value instanceof Set) return walk(firstOf(value, budget.left + 1), depth + 1, budget);
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (let i = 0; i < value.length; i++) {
      // Checked before the item is read: once spent, the rest aren't.
      if (budget.left <= 0) {
        items.push(TOO_MUCH);
        break;
      }
      items.push(walk(value[i], depth + 1, budget));
    }
    return items;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    // toJSON (if it's here, it threw) is how to log the value, not part of it.
    if (DROPPED_FIELDS.includes(key) || key === 'toJSON') continue;
    // Checked before the field (maybe a getter) is read: once spent, the
    // rest aren't, and one marker stands for them.
    if (budget.left <= 0) {
      out[MORE_FIELDS] = TOO_MUCH;
      break;
    }
    try {
      const v = (value as Record<string, unknown>)[key];
      if (typeof v === 'function') continue;
      if (isSecretField(key)) {
        budget.left--;
        out[key] = redacted(v);
      }
      else if (isRawHeaders(key, v)) out[key] = scrubRawHeaders(v, (x) => walk(x, depth + 2, budget), () => budget.left <= 0);
      else out[key] = walk(v, depth + 1, budget);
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
