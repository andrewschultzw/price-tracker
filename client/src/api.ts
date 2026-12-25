import type { ManyLinksGo, StoreChecks, Tracker, PriceRecord, ScrapeResult, User, InviteCode, SetupStatus, Overlap, Project, BasketMember, ProjectDetail, WebPushDevice, SubscribePayload, TrackerUrlCondition, Purchase, PurchaseWithTracker, SavingsSummary, TrackerPriceStats } from './types';

import { loginUrlReturningTo } from './lib/safe-return-path';
import { replyText, SessionExpiredError, UNREACHABLE } from './lib/error-text';

export { SessionExpiredError };

const BASE = '/api';

/**
 * fetch(), but a request that never got a reply (offline, the server down)
 * fails with a plain sentence instead of the browser's own ("Failed to
 * fetch"). It carries no status, so it says nothing about the session
 * (isSessionUnknown). A request its caller cancelled fails as it always did.
 */
async function send(url: string, init?: RequestInit): Promise<Response> {
  try {
    return await fetch(url, init);
  } catch (err) {
    if (init?.signal?.aborted) throw err;
    throw new Error(UNREACHABLE, { cause: err });
  }
}

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await authedFetch(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });

  if (!res.ok) throw await failure(res);
  if (res.status === 204) return undefined as T;
  return res.json();
}

/**
 * fetch() for a signed-in call. A 401 renews the session (one renewal per
 * tab, shared with every other call) and retries once. A refused renewal or
 * a second 401 sends the user to the login page, which brings them back
 * here once they have signed in (`?next=`); a rate-limited renewal
 * throws a 429 HttpError, and one that couldn't reach the server (offline,
 * a 5xx during a deploy) throws an error, since the session may be fine.
 * Any other reply is
 * returned as it is, so callers keep their own status handling (a 404, the
 * invite quota).
 *
 * Retrying a write is safe: every signed-in route checks the session before
 * it does anything, so a 401 means nothing was written.
 */
async function authedFetch(url: string, init?: RequestInit): Promise<Response> {
  const attempt = () => send(url, { credentials: 'include', ...init });
  const res = await attempt();
  if (res.status !== 401) return res;
  const renewed = await refreshSession();
  const unknown = sessionUnknown(renewed);
  if (unknown) throw unknown;
  if (renewed === 'renewed') {
    const retry = await attempt();
    if (retry.status !== 401) return retry;
  }
  // A full page load, so the page to come back to rides in the URL (?next=).
  window.location.href = loginUrlReturningTo(window.location.pathname + window.location.search);
  throw new SessionExpiredError();
}

/**
 * The file name a Content-Disposition header gives: `filename*` (RFC 6266,
 * UTF-8 and percent-encoded, RFC 5987) when it is there and readable, else
 * the plain `filename`. Null when it names none.
 */
export function dispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const extended = /filename\*\s*=\s*UTF-8''([^;]+)/i.exec(header)?.[1];
  if (extended) {
    try {
      return decodeURIComponent(extended.trim());
    } catch (err) {
      // A broken percent-encoding: the plain name, if any, below.
      console.warn('Content-Disposition filename* is not valid percent-encoding', err);
    }
  }
  return /filename\s*=\s*"([^"]+)"/i.exec(header)?.[1] ?? /filename\s*=\s*([^;\s"]+)/i.exec(header)?.[1] ?? null;
}

/**
 * Save a tracker's full price history as a file (CSV or JSON). Fetched
 * through authedFetch, so a session whose access token expired renews (a
 * plain link would download the 401 instead). Named as the server names it.
 */
export async function downloadPriceHistory(trackerId: number, format: 'csv' | 'json'): Promise<void> {
  const res = await authedFetch(`${BASE}/trackers/${trackerId}/export?format=${format}`);
  if (!res.ok) throw await failure(res);
  const blob = await res.blob();
  const named = dispositionFilename(res.headers.get('Content-Disposition'));
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = named ?? `price-history-${trackerId}.${format}`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // After the click has handed the file to the browser.
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/** Where a user who must change their password is sent (a bare page). */
export const CHANGE_PASSWORD_PATH = '/change-password';

/**
 * The error for a failed response. A 403 with the exact code
 * `password_change_required` (after an admin reset) also sends the user to
 * the change-password page, unless they are already there: no other 403
 * redirects, so a plain "not allowed" can't start a loop.
 */
async function failure(res: Response): Promise<HttpError> {
  const body = await res.json().catch(() => ({}));
  if (res.status === 403 && body?.code === 'password_change_required'
      && window.location.pathname !== CHANGE_PASSWORD_PATH) {
    window.location.href = CHANGE_PASSWORD_PATH;
  }
  return Object.assign(httpError(replyText(body, res.status), res.status), typeof body?.code === 'string' ? { code: body.code } : {});
}

/** An Error from request(), carrying the HTTP status, and the reply's code if it has one. */
export type HttpError = Error & { status?: number; code?: string };

function httpError(message: string, status: number): HttpError {
  return Object.assign(new Error(message), { status });
}

/**
 * The error for a renewal that says nothing about the session, or null: a
 * rate-limited one (a 429 HttpError) or one that never got the app's answer
 * (no status). The session may be fine, so neither is a sign-out.
 */
function sessionUnknown(renewed: Renewal): HttpError | null {
  if (renewed === 'busy') return httpError('Too many requests, please try again shortly', 429);
  if (renewed === 'unavailable') {
    return new Error("Couldn't reach the server to renew your session. Check your connection and try again.");
  }
  return null;
}

/**
 * Whether an error from the page-load sign-in check (getMe, getSetupStatus)
 * says nothing about the session: no answer from the app (no network, or a
 * renewal that couldn't reach it: no status), a 5xx, a timeout (408) or a
 * rate limit (429). Any other reply (the 401 after a refused renewal) means
 * signed out.
 */
export function isSessionUnknown(err: unknown): boolean {
  const status = (err as HttpError | null)?.status;
  return status === undefined || status >= 500 || status === 408 || status === 429;
}

/**
 * The /auth/ calls. They never redirect to the login page; with `renew`
 * (the "who am I?" check on every page load) a 401 first renews the session
 * and retries once, so a page opened after the 15-minute access token
 * expired stays signed in while the refresh token is good. A failed call
 * throws an HttpError with the reply's status; with `renew`, a renewal that
 * says nothing about the session throws sessionUnknown's error instead of
 * the 401, so the caller doesn't take it for a sign-out.
 */
async function authRequest<T>(path: string, options?: RequestInit, renew = false): Promise<T> {
  const attempt = () => send(`${BASE}${path}`, {
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    ...options,
  });
  let res = await attempt();
  if (renew && res.status === 401) {
    const renewed = await refreshSession();
    const unknown = sessionUnknown(renewed);
    if (unknown) throw unknown;
    if (renewed === 'renewed') res = await attempt();
  }
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw httpError(replyText(body, res.status), res.status);
  }
  if (res.status === 204) return undefined as T;
  return res.json();
}

/**
 * Renew the session: one renewal at a time per tab. Every request that gets
 * a 401 while a renewal is under way waits for that same renewal instead of
 * starting its own with the same refresh token (which the first renewal
 * rotates). Other tabs are covered by the server's short grace window.
 *
 * Only 'refused' (the server's 401: no live refresh token) means signed
 * out. 'busy' is the server's rate limit (429), and 'unavailable' a renewal
 * that never got an answer from the app (no network, or any other status,
 * such as a proxy's 502 during a deploy): the session may be fine, so
 * callers must not treat either as signed out.
 *
 * 'none' is signed out too: the browser had no refresh token to send (a
 * guest), where 'refused' is a sign-in that has ended.
 */
type Renewal = 'renewed' | 'refused' | 'none' | 'busy' | 'unavailable';
let renewal: Promise<Renewal> | null = null;
/**
 * A sign-in ended while this page was open. A refusal may delete the
 * cookies, after which another renewal says 'none', as for a guest.
 */
let endedHere = false;

/**
 * Requests in this tab whose replies set this session's cookies (a renewal,
 * a password change). Logging out waits for them: see settleSessionChanges.
 */
const sessionChanges = new Set<Promise<unknown>>();
function trackSessionChange<T>(request: Promise<T>): Promise<T> {
  sessionChanges.add(request);
  const done = () => { sessionChanges.delete(request); };
  request.then(done, done);
  return request;
}

/** How many are under way (tests: a finished one must not stay listed). */
export function _sessionChangesUnderWayForTests(): number {
  return sessionChanges.size;
}

function refreshSession(): Promise<Renewal> {
  if (!renewal) {
    renewal = trackSessionChange((async (): Promise<Renewal> => {
      try {
        const res = await fetch(`${BASE}/auth/refresh`, { method: 'POST', credentials: 'include' });
        if (res.ok) return 'renewed';
        if (res.status === 401) {
          const body = await res.json().catch(() => ({}));
          if (body?.code === 'no_refresh_token') return 'none';
          endedHere = true;
          return 'refused';
        }
        if (res.status === 429) return 'busy';
        console.error('Session renewal failed', { status: res.status });
        return 'unavailable';
      } catch (err) {
        console.error('Session renewal failed', err);
        return 'unavailable';
      }
    })()).finally(() => { renewal = null; });
  }
  return renewal;
}

// Auth
export const login = (email: string, password: string) =>
  authRequest<User>('/auth/login', { method: 'POST', body: JSON.stringify({ email, password }) });

export const register = (data: {
  email: string; password: string; display_name: string;
  invite_code?: string; setup_token?: string;
}) => authRequest<User>('/auth/register', { method: 'POST', body: JSON.stringify(data) });

/** How long logging out waits for session changes already under way. */
export const LOGOUT_SETTLE_WAIT_MS = 4000;
/** How long the logout request itself may take before it fails. */
export const LOGOUT_REQUEST_TIMEOUT_MS = 8000;

/**
 * Wait, for at most `timeoutMs`, for this tab's requests that set session
 * cookies (a renewal, a password change) if any are under way. Logging out
 * does this first: such a reply landing after the logout request would set
 * fresh cookies for the session just ended. The logout then carries the
 * newest cookie and ends that session. The server also refuses a password
 * change whose session a logout ended, and ends a just-rotated token's
 * replacement, but the access token in a late renewal reply would still
 * work for up to 15 minutes. Other tabs' requests aren't covered.
 */
export async function settleSessionChanges(timeoutMs: number): Promise<void> {
  if (sessionChanges.size === 0) return;
  const pending = Promise.allSettled([...sessionChanges]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = new Promise<'gave-up'>(resolve => { timer = setTimeout(() => resolve('gave-up'), timeoutMs); });
  try {
    if (await Promise.race([pending, gaveUp]) === 'gave-up') {
      console.warn(`Logging out without waiting longer for a session renewal or password change (over ${timeoutMs} ms)`);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Ends this session. Fails after LOGOUT_REQUEST_TIMEOUT_MS; the browser
 * then keeps its cookies, though the server may still have ended the
 * session (the next request that needs it sends the user to log in).
 */
export async function logout(): Promise<{ success: boolean }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGOUT_REQUEST_TIMEOUT_MS);
  try {
    const done = await authRequest<{ success: boolean }>('/auth/logout', { method: 'POST', signal: controller.signal });
    endedHere = false;
    return done;
  } finally {
    clearTimeout(timer);
  }
}

export const getMe = () => authRequest<User>('/auth/me', undefined, true);

/**
 * Change your own password. Every other session ends; this browser gets new
 * cookies and stays signed in. `revokeApiTokens` also revokes your API keys
 * (the browser extension's). A 401 (the 15-minute access cookie ran out while
 * the form was open) renews the session and retries once: the server writes
 * nothing before it has a valid session. Its reply sets new cookies, so
 * logging out waits for it (trackSessionChange).
 */
export const changePassword = (current_password: string, new_password: string, revokeApiTokens = false) =>
  trackSessionChange(authRequest<{ success: true; revoked_api_tokens: number }>('/auth/change-password', {
    method: 'POST',
    body: JSON.stringify({ current_password, new_password, revoke_api_tokens: revokeApiTokens }),
  }, true));

export const getSetupStatus = () => authRequest<SetupStatus>('/auth/setup-status');

/**
 * The public password-reset calls. They keep the HTTP status (HttpError), so
 * the pages can tell a rate limit (429) from a refusal (400), and they never
 * redirect.
 */
async function publicRequest<T>(path: string, body: unknown): Promise<T> {
  const res = await send(`${BASE}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    credentials: 'include',
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw httpError(replyText(data, res.status), res.status);
  return data as T;
}

/** Ask for an admin-approved reset. The reply is the same whether or not the account exists. */
export const requestPasswordReset = (email: string) =>
  publicRequest<{ ok: true }>('/auth/password-reset/request', { email });
export const checkResetLink = (token: string) =>
  publicRequest<{ valid: boolean }>('/auth/password-reset/check', { token });
export const completePasswordReset = (token: string, new_password: string) =>
  publicRequest<{ ok: true }>('/auth/password-reset/complete', { token, new_password });

/** The inactivity reminder's "I don't need my account" link: check it, then pause. */
export const checkPauseLink = (token: string) =>
  publicRequest<{ valid: boolean }>('/auth/account-pause/check', { token });
export const confirmAccountPause = (token: string) =>
  publicRequest<{ ok: true }>('/auth/account-pause/confirm', { token });

// Trackers
export const getTrackers = () => request<Tracker[]>('/trackers');

/** A tracker's public-page slug, or null when it has no public page (404). */
export async function getTrackerPublicSlug(id: number): Promise<string | null> {
  const r = await authedFetch(`${BASE}/trackers/${id}/public-slug`);
  if (r.status === 404) return null;
  if (!r.ok) throw await failure(r);
  const data = await r.json() as { slug?: string | null };
  return data.slug ?? null;
}

export const getTracker = (id: number) => request<Tracker>(`/trackers/${id}`);
export const createTracker = (data: {
  name: string; url: string;
  threshold_price?: number | null; check_interval_minutes?: number;
  css_selector?: string | null; condition?: TrackerUrlCondition;
}) => request<Tracker>('/trackers', { method: 'POST', body: JSON.stringify(data) });
export const updateTracker = (id: number, data: Partial<Tracker>) =>
  request<Tracker>(`/trackers/${id}`, { method: 'PUT', body: JSON.stringify(data) });
export const deleteTracker = (id: number) =>
  request<void>(`/trackers/${id}`, { method: 'DELETE' });
export const addTag = (id: number, tag: string) =>
  request<{ tags: string[] }>(`/trackers/${id}/tags`, { method: 'POST', body: JSON.stringify({ tag }) });
export const removeTag = (id: number, tag: string) =>
  request<{ tags: string[] }>(`/trackers/${id}/tags`, { method: 'DELETE', body: JSON.stringify({ tag }) });
export const checkTracker = (id: number) =>
  request<Tracker & { store_checks: StoreChecks }>(`/trackers/${id}/check`, { method: 'POST' });
export const testScrape = (url: string, css_selector?: string, condition?: TrackerUrlCondition) =>
  request<ScrapeResult>('/trackers/test-scrape', {
    method: 'POST', body: JSON.stringify({ url, css_selector, condition }),
  });
/**
 * Several links at once: the server adds them one after the other. `key` is
 * made up here, so that sending a start again (its answer got lost) gives
 * the same go, not a second one.
 */
export const startManyLinks = (key: string, links: string[]) =>
  request<ManyLinksGo>('/trackers/many', { method: 'POST', body: JSON.stringify({ key, links }) });
/** The last go: running, or ended within the hour. */
export const getLastManyLinks = () => request<{ go: ManyLinksGo | null }>('/trackers/many');
/** Asked again and again: one that hangs (a phone that slept) must not hold up the next. */
export const getManyLinks = (key: string) =>
  request<ManyLinksGo>(`/trackers/many/${key}`, { signal: AbortSignal.timeout(15_000) });
export const stopManyLinks = (key: string) =>
  request<ManyLinksGo>(`/trackers/many/${key}/stop`, { method: 'POST' });
// Share-target dedup (phase 2): server-side normalized-URL match.
export const matchTrackerByUrl = (url: string) =>
  request<{ tracker_id: number | null }>(`/trackers/match?url=${encodeURIComponent(url)}`);
/** A share led to an item that is there already: its owner wants it, whoever added it. The item waits for this, so not for long. */
export const noteAskedFor = (id: number) =>
  request<void>(`/trackers/${id}/asked-for`, { method: 'POST', signal: AbortSignal.timeout(5_000) });
export const getOverlap = (trackerId: number) =>
  request<Overlap>(`/trackers/${trackerId}/overlap`);
export const getOverlapCounts = () =>
  request<Record<number, number>>('/trackers/overlap-counts');

// Price history
/** For the chart: all of it without a range, and thinned by the server when there is a lot. */
export const getPriceHistory = (id: number, range?: string) =>
  request<PriceRecord[]>(`/trackers/${id}/prices?thin=1${range ? `&range=${range}` : ''}`);
export const getSparklines = () =>
  request<Record<string, number[]>>('/trackers/sparklines');
export interface TrackerStat {
  sparkline: number[]
  min_price: number | null
  min_price_at: string | null
}
export const getTrackerStats = () =>
  request<Record<string, TrackerStat>>('/trackers/stats');
// Per-tracker price-context stats (deal-intelligence phase 1). Distinct from
// getTrackerStats above, which is the dashboard sparkline batch endpoint.
export const getTrackerPriceStats = (id: number) =>
  request<TrackerPriceStats>(`/trackers/${id}/stats`);

// Notifications
export interface NotificationHistoryRow {
  id: number
  tracker_id: number
  tracker_url_id: number | null
  tracker_name: string
  tracker_url: string
  seller_url: string | null
  price: number
  /** The target then; 0 when there was none. */
  threshold_price: number
  /** Why it was sent (server migration v20). */
  alert_type?: 'threshold' | 'low_30d' | 'low_90d' | 'low_all_time' | 'back_in_stock' | 'digest'
  /** "15% below its usual $45.00", "Dropped from $45.00 to $42.50" or both; null when it was sent for neither (server migration v50). */
  reason?: string | null
  sent_at: string
  channel: string | null
  /** The product key of the page the price was read on, if known. */
  page_key?: string | null
  /** The store's label when it was sent (server migration v48; before that, its label now). */
  condition?: TrackerUrlCondition | null
  // The price's store's currency, from the page it was read on (older
  // servers: absent; lib/money.ts alertCurrency then goes by the links).
  currency?: string
  // Read-state (server migration v22). Null = unread.
  read_at?: string | null
}
export const getNotificationHistory = (trackerId?: number, limit?: number) => {
  const params = new URLSearchParams()
  if (trackerId != null) params.set('tracker_id', String(trackerId))
  if (limit != null) params.set('limit', String(limit))
  const qs = params.toString()
  return request<NotificationHistoryRow[]>(`/notifications${qs ? '?' + qs : ''}`)
}
// Real unread state (server migration v22): the badge reads a bare count,
// and opening the notifications page bulk-marks everything read.
export const getUnreadNotificationCount = () =>
  request<{ count: number }>('/notifications/unread-count')
export const markNotificationsRead = () =>
  request<{ marked: number }>('/notifications/mark-read', { method: 'POST' })

// Seller URLs (tracker_urls)
import type { LinkChange, LinkCheck, LinkReading, NewLink, TrackerUrl } from './types'
export const getTrackerUrls = (trackerId: number) =>
  request<TrackerUrl[]>(`/trackers/${trackerId}/urls`);
export const addTrackerUrl = (
  trackerId: number,
  url: string,
  condition: TrackerUrlCondition = 'new',
) =>
  request<TrackerUrl[]>(`/trackers/${trackerId}/urls`, {
    method: 'POST', body: JSON.stringify({ url, condition }),
  });
export const deleteTrackerUrl = (trackerId: number, urlId: number) =>
  request<TrackerUrl[]>(`/trackers/${trackerId}/urls/${urlId}`, { method: 'DELETE' });
export const updateTrackerUrlCondition = (
  trackerId: number,
  urlId: number,
  condition: TrackerUrlCondition,
) =>
  request<void>(`/trackers/${trackerId}/urls/${urlId}`, {
    method: 'PATCH', body: JSON.stringify({ condition }),
  });
/** Have the server read a new link for a store. Changes nothing. */
export const checkNewLink = (trackerId: number, urlId: number, link: NewLink) =>
  request<LinkCheck>(`/trackers/${trackerId}/urls/${urlId}/link/check`, {
    method: 'POST', body: JSON.stringify(link),
  });
/** Change a store's link. `seen`: what the page showed; if the server has read something else, nothing changes and it is asked again. */
export const changeLink = (trackerId: number, urlId: number, link: NewLink, seen: LinkReading | null) =>
  request<LinkChange>(`/trackers/${trackerId}/urls/${urlId}/link`, {
    method: 'POST', body: JSON.stringify({ ...link, seen }),
  });

// Settings
export const getSettings = () => request<Record<string, string>>('/settings');
export const updateSettings = (data: Record<string, string>) =>
  request<Record<string, string>>('/settings', { method: 'PUT', body: JSON.stringify(data) });

/** Which kinds of alert the server can send, and the address its mail comes from. */
export interface AlertChoices { email: boolean; push: boolean; email_from: string | null }
export const getAlertChoices = () => request<AlertChoices>('/settings/alert-choices');

// Release notes for the What's new card (signed in). Notes are plain text.
export interface LatestRelease { version: string; notes: string[] }
export const getLatestRelease = () => request<LatestRelease>('/releases/latest');

export interface ChannelTestResult { success: boolean; error?: string }
export const testWebhook = (url: string) =>
  request<ChannelTestResult>('/settings/test-webhook', {
    method: 'POST', body: JSON.stringify({ url }),
  });
export const testNtfy = (url: string, token?: string) =>
  request<ChannelTestResult>('/settings/test-ntfy', {
    method: 'POST', body: JSON.stringify({ url, token }),
  });
export const testGenericWebhook = (url: string) =>
  request<ChannelTestResult>('/settings/test-generic-webhook', {
    method: 'POST', body: JSON.stringify({ url }),
  });
export const testEmail = (recipient: string) =>
  request<ChannelTestResult>('/settings/test-email', {
    method: 'POST', body: JSON.stringify({ recipient }),
  });

// Admin: password reset requests (cookie-only on the server).
export type ResetRequestStatus = 'pending' | 'approved' | 'denied' | 'completed' | 'expired' | 'superseded';
export interface ResetRequest {
  id: number;
  user_id: number;
  email: string;
  display_name: string;
  email_verified_at: string | null;
  status: ResetRequestStatus;
  request_count: number;
  requested_at: string;
  last_requested_at: string;
  decided_at: string | null;
  decided_by_name: string | null;
  token_expires_at: string | null;
  email_sent_at: string | null;
}
export const listResetRequests = (which: 'open' | 'recent' = 'open') =>
  request<ResetRequest[]>(`/admin/password-resets?status=${which}`);
export const countResetRequests = () => request<{ pending: number }>('/admin/password-resets/count');
export const approveResetRequest = (id: number) =>
  request<{ status: 'approved'; expires_at: string }>(`/admin/password-resets/${id}/approve`, { method: 'POST', body: '{}' });
export const resendResetLink = (id: number) =>
  request<{ status: 'approved'; expires_at: string }>(`/admin/password-resets/${id}/resend`, { method: 'POST', body: '{}' });
export const denyResetRequest = (id: number) =>
  request<{ status: 'denied' }>(`/admin/password-resets/${id}/deny`, { method: 'POST', body: '{}' });

// Admin
export const getUsers = () => request<User[]>('/admin/users');
export const adminUpdateUser = (id: number, data: { role?: string; is_active?: number }) =>
  request<User>(`/admin/users/${id}`, { method: 'PATCH', body: JSON.stringify(data) });
export const adminDeleteUser = (id: number) =>
  request<void>(`/admin/users/${id}`, { method: 'DELETE' });
export const resetUserPassword = (id: number, new_password: string) =>
  request<{ success: boolean }>(`/admin/users/${id}/reset-password`, {
    method: 'POST', body: JSON.stringify({ new_password }),
  });
export const createInvite = (expiresAt?: string) =>
  request<InviteCode>('/admin/invites', {
    method: 'POST', body: JSON.stringify({ expires_at: expiresAt }),
  });
export const getInvites = () => request<InviteCode[]>('/admin/invites');
export const deleteInvite = (id: number) =>
  request<void>(`/admin/invites/${id}`, { method: 'DELETE' });

// Patient browser: stores it is backing off from after a denial (admin).
export interface PausedStore { host: string; until: string; deny_step: number }
export const getPausedStores = () =>
  request<{ paused_hosts: PausedStore[] }>('/admin/browser-box/paused');
export const resumePausedStore = (host: string) =>
  request<{ ok: true }>(`/admin/browser-box/hosts/${encodeURIComponent(host)}/resume`, { method: 'POST' });

// Projects
export function listProjects(status?: 'active' | 'archived'): Promise<Project[]> {
  const path = status ? `/projects?status=${status}` : '/projects';
  return request<Project[]>(path);
}

export function createProject(args: { name: string; target_total: number }): Promise<Project> {
  return request<Project>('/projects', {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export function getProject(id: number): Promise<ProjectDetail> {
  return request<ProjectDetail>(`/projects/${id}`);
}

export function updateProject(
  id: number,
  args: { name?: string; target_total?: number; status?: 'active' | 'archived' },
): Promise<Project> {
  return request<Project>(`/projects/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(args),
  });
}

export function deleteProject(id: number): Promise<void> {
  return request<void>(`/projects/${id}`, { method: 'DELETE' });
}

export function addProjectTracker(
  projectId: number,
  args: { tracker_id: number; per_item_ceiling?: number | null; position?: number },
): Promise<BasketMember[]> {
  return request<BasketMember[]>(`/projects/${projectId}/trackers`, {
    method: 'POST',
    body: JSON.stringify(args),
  });
}

export function removeProjectTracker(projectId: number, trackerId: number): Promise<void> {
  return request<void>(`/projects/${projectId}/trackers/${trackerId}`, { method: 'DELETE' });
}

export function updateProjectTracker(
  projectId: number,
  trackerId: number,
  args: { per_item_ceiling?: number | null; position?: number },
): Promise<BasketMember[]> {
  return request<BasketMember[]>(`/projects/${projectId}/trackers/${trackerId}`, {
    method: 'PATCH',
    body: JSON.stringify(args),
  });
}

// === Web Push ===

export function subscribeWebPush(payload: SubscribePayload): Promise<WebPushDevice> {
  return request<WebPushDevice>('/web-push/subscribe', {
    method: 'POST',
    body: JSON.stringify(payload),
  });
}

export function listWebPushDevices(): Promise<WebPushDevice[]> {
  return request<WebPushDevice[]>('/web-push/devices');
}

export function deleteWebPushDevice(id: number, signal?: AbortSignal): Promise<void> {
  return request<void>(`/web-push/subscriptions/${id}`, { method: 'DELETE', signal });
}

/** Send a test notification to one of the user's own devices. */
export function testWebPushDevice(id: number): Promise<ChannelTestResult> {
  return request<ChannelTestResult>(`/web-push/subscriptions/${id}/test`, { method: 'POST' });
}

// === API Tokens (Connected Apps) ===

export interface ApiTokenSummary {
  id: number;
  name: string;
  prefix: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

export interface CreatedApiToken extends ApiTokenSummary {
  token: string; // plaintext, only here
}

export async function listApiTokens(): Promise<ApiTokenSummary[]> {
  const r = await authedFetch('/api/settings/api-tokens');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function createApiToken(name: string): Promise<CreatedApiToken> {
  const r = await authedFetch('/api/settings/api-tokens', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function revokeApiToken(id: number): Promise<void> {
  const r = await authedFetch(`/api/settings/api-tokens/${id}`, {
    method: 'DELETE',
  });
  if (!r.ok) throw await failure(r);
}

// === App keys: another app adds items with one ===

export interface AppKeySummary {
  id: number;
  name: string;
  prefix: string;
  created_at: string;
  expires_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export async function listAppKeys(): Promise<AppKeySummary[]> {
  const r = await authedFetch('/api/settings/app-keys');
  if (!r.ok) throw await failure(r);
  return ((await r.json()) as { keys: AppKeySummary[] }).keys;
}

/** `key` is the key itself, sent this once. */
export async function createAppKey(name: string): Promise<AppKeySummary & { key: string }> {
  const r = await authedFetch('/api/settings/app-keys', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function revokeAppKey(id: number): Promise<void> {
  const r = await authedFetch(`/api/settings/app-keys/${id}/revoke`, { method: 'POST' });
  if (!r.ok) throw await failure(r);
}

// === Per-user invites (Settings → Invites card) ===

export interface InviteQuota {
  used: number;
  /** null = unlimited (admin) */
  remaining: number | null;
  default: number;
}

export async function getMyInvites(): Promise<InviteCode[]> {
  const r = await authedFetch('/api/invites');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function getMyInviteQuota(): Promise<InviteQuota> {
  const r = await authedFetch('/api/invites/quota');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function createMyInvite(expires_at?: string): Promise<InviteCode> {
  const r = await authedFetch('/api/invites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ expires_at }),
  });
  if (r.status === 429) throw new Error('QUOTA_REACHED');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function deleteMyInvite(id: number): Promise<void> {
  const r = await authedFetch(`/api/invites/${id}`, {
    method: 'DELETE',
  });
  if (!r.ok) throw await failure(r);
}

// === Public product pages (anonymous /p/<slug>) ===

export interface PublicProduct {
  slug: string;
  display_name: string;
  normalized_url: string;
  // A real link to the product (cleaned server-side); null when there is none.
  product_url: string | null;
  lowest_current_price: number | null;
  lowest_ever_price: number | null;
  sample_count: number;
  first_observed: string | null;
  price_history: Array<{ date: string; price: number }>;
}

/**
 * Fetch a public product page payload by slug. Deliberately omits
 * `credentials: 'include'` — these endpoints are public and we don't
 * want to send the authenticated user's cookie when it isn't needed.
 * Throws Error('NOT_FOUND') on 404 so the caller can render a clean
 * "Product not found" state.
 */
export async function getPublicProduct(slug: string): Promise<PublicProduct> {
  const r = await send(`/api/public/products/${encodeURIComponent(slug)}`);
  if (r.status === 404) throw new Error('NOT_FOUND');
  if (!r.ok) throw await failure(r);
  return r.json();
}

// === Wishlist / gift mode ===

export interface OwnerWishlistItem extends Tracker {
  /** Every store that counts is known to have none. */
  out_of_stock?: boolean;
}

export interface OwnerWishlist {
  items: OwnerWishlistItem[];
  count: number;
  /** The name guests see; '' is none. */
  guest_name?: string;
}

export interface PublicWishlistItem {
  tracker_id: number;
  name: string;
  /** Null when the item has no new store to link to. */
  url: string | null;
  last_price: number | null;
  ai_verdict_tier: 'BUY' | 'WAIT' | 'HOLD' | null;
  ai_verdict_reason: string | null;
  /** Absent on the viewer's own list (own_list). */
  is_claimed?: boolean;
  /** The label of the store whose price is shown; null with no price. */
  price_condition?: TrackerUrlCondition | null;
  /** No new store has it now; last_price is then null. */
  no_new_price?: boolean;
  /** Every store that counts is known to have none. */
  out_of_stock?: boolean;
  /** The store's currency, from where the link led (older servers: absent). */
  currency?: string;
}

export interface PublicWishlist {
  display_name: string | null;
  /** The viewer is the list's signed-in owner: claims are left out. */
  own_list?: boolean;
  items: PublicWishlistItem[];
}

export async function getMyWishlist(): Promise<OwnerWishlist> {
  const r = await authedFetch('/api/wishlist/me');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function getWishlistShareToken(): Promise<{ token: string; share_url: string }> {
  const r = await authedFetch('/api/wishlist/share-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function rotateWishlistShareTokenApi(): Promise<{ token: string; share_url: string }> {
  const r = await authedFetch('/api/wishlist/share-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ rotate: true }),
  });
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function setTrackerWishlist(trackerId: number, isWishlisted: boolean): Promise<void> {
  const r = await authedFetch(`/api/wishlist/items/${trackerId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ is_wishlisted: isWishlisted }),
  });
  if (!r.ok) throw await failure(r);
}

/** A sign-in this browser had is over: it isn't shown the list as a guest would be. */
const signInEnded = () => Object.assign(
  httpError('Your sign-in has run out. Sign in again to open this list.', 401), { code: SIGN_IN_ENDED });
export const SIGN_IN_ENDED = 'sign_in_ended';

/**
 * Give up a sign-in that has ended, so this browser counts as a guest. For
 * someone who can't sign in again (their account was closed) but still has
 * its dead cookie. Leaves a sign-in that is live after all (made in another
 * tab meanwhile) as it is.
 */
export async function forgetEndedSignIn(): Promise<void> {
  try {
    await settleSignIn();
  } catch (err) {
    if ((err as HttpError).code !== SIGN_IN_ENDED) throw err;
    await logout();
  }
}

/**
 * Whether this browser is signed in, renewing a sign-in that has run out.
 * False only for a browser with no sign-in at all. Throws when that can't
 * be told (offline, a 5xx, a rate limit) and when a sign-in has ended.
 */
async function settleSignIn(): Promise<boolean> {
  const me = await send(`${BASE}/auth/me`, { credentials: 'include' });
  if (!me.ok) {
    if (me.status !== 401) throw await failure(me);
    const renewed = await refreshSession();
    const unknown = sessionUnknown(renewed);
    if (unknown) throw unknown;
    if (renewed !== 'renewed') {
      if (endedHere) throw signInEnded();
      return false;
    }
  }
  endedHere = false;
  return true;
}

/**
 * fetch() for the shared wishlist, which guests open without signing in and
 * which leaves claims out for its owner. The access cookie disappears when
 * it runs out, and the server would then take the owner for a guest: so the
 * sign-in is settled before every call, and the server is told when there
 * is one (it answers 401, before reading or writing anything, unless it
 * sees that sign-in live). Never from the browser's cache, which may hold
 * an answer given to a guest.
 */
async function wishlistFetch(path: string, init?: { method: string; body: string }): Promise<Response> {
  const attempt = (signedIn: boolean) => send(`${BASE}/public/wishlist/${path}`, {
    credentials: 'include',
    cache: 'no-store',
    ...init,
    headers: { 'Content-Type': 'application/json', ...(signedIn && { 'X-Signed-In': '1' }) },
  });
  const res = await attempt(await settleSignIn());
  if (res.status !== 401) return res;
  const renewed = await refreshSession();
  const unknown = sessionUnknown(renewed);
  if (unknown) throw unknown;
  if (renewed !== 'renewed') throw signInEnded();
  return attempt(true);
}

/**
 * Fetch a shared wishlist by its token. Throws 'NOT_FOUND' on 404 so the
 * page can render a clean error state.
 */
export async function getPublicWishlist(token: string): Promise<PublicWishlist> {
  const r = await wishlistFetch(encodeURIComponent(token));
  if (r.status === 404) throw new Error('NOT_FOUND');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function claimWishlistItem(token: string, trackerId: number): Promise<{ claim_token: string }> {
  const r = await wishlistFetch(`${encodeURIComponent(token)}/claim/${trackerId}`, {
    method: 'POST',
    body: JSON.stringify({}),
  });
  if (r.status === 409) throw new Error('ALREADY_CLAIMED');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function unclaimWishlistItem(token: string, trackerId: number, claimToken: string): Promise<void> {
  const r = await wishlistFetch(`${encodeURIComponent(token)}/claim/${trackerId}`, {
    method: 'DELETE',
    body: JSON.stringify({ claim_token: claimToken }),
  });
  if (!r.ok) throw await failure(r);
}

// === Community deal feed (anonymous /deals) ===

export interface DealFeedEntry {
  slug: string;
  display_name: string;
  current_price: number;
  threshold_price: number;
  drop_pct: number;
  hours_ago: number;
  normalized_url: string;
}

export interface DealFeedResponse {
  entries: DealFeedEntry[];
  generated_at: string;
}

/**
 * Fetch the public community deal feed. Like getPublicProduct, this
 * deliberately omits `credentials: 'include'` — the endpoint is fully
 * public and we don't want to send the authenticated user's cookie when
 * it isn't needed.
 */
export async function getCommunityDeals(): Promise<DealFeedResponse> {
  const r = await send('/api/public/deals');
  if (!r.ok) throw await failure(r);
  return r.json();
}

// === Purchased tracking + savings rollup ===

export function createPurchase(
  trackerId: number,
  body: { purchase_price?: number; quantity?: number; purchased_at?: string; tracker_url_id?: number | null; keep_watching?: boolean },
): Promise<{ purchase: Purchase; tracker: Tracker }> {
  return request<{ purchase: Purchase; tracker: Tracker }>(`/trackers/${trackerId}/purchases`, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function listPurchases(params: { limit?: number; offset?: number } = {}): Promise<{ purchases: PurchaseWithTracker[]; total: number }> {
  const q = new URLSearchParams();
  if (params.limit !== undefined) q.set('limit', String(params.limit));
  if (params.offset !== undefined) q.set('offset', String(params.offset));
  const qs = q.toString();
  return request<{ purchases: PurchaseWithTracker[]; total: number }>(`/purchases${qs ? '?' + qs : ''}`);
}

export function patchPurchase(
  id: number,
  body: { purchase_price?: number; quantity?: number; purchased_at?: string; tracker_url_id?: number | null },
): Promise<{ purchase: Purchase }> {
  return request<{ purchase: Purchase }>(`/purchases/${id}`, {
    method: 'PATCH',
    body: JSON.stringify(body),
  });
}

export function deletePurchase(id: number): Promise<{ ok: true; tracker: Tracker }> {
  return request<{ ok: true; tracker: Tracker }>(`/purchases/${id}`, { method: 'DELETE' });
}

// === Autonomous purchasing (buy-arm) ===

/**
 * Arm or disarm the autonomous-purchase intent for a tracker.
 * Uses the shared request() helper so auth + token-refresh are handled
 * automatically — mirrors how updateTracker is written.
 */
export const setTrackerArm = (id: number, buy_armed: boolean, buy_quantity?: number) =>
  request<Tracker>(`/trackers/${id}`, {
    method: 'PUT',
    body: JSON.stringify(buy_quantity === undefined ? { buy_armed } : { buy_armed, buy_quantity }),
  });

export interface BuyIntentView {
  intent: {
    status: string;
    asin: string;
    price_at_arm: number;
    threshold_at_arm: number;
    quantity: number;
    expires_at: string;
  };
  tracker: { id: number; name: string };
  buyUrl: string | null;
}

/**
 * Fetch a buy-intent confirmation page payload by token.
 * A signed-in route: authedFetch renews an expired session, and the
 * helper keeps its own 404 throw (request() would give the generic error).
 */
export async function getBuyIntent(token: string): Promise<BuyIntentView> {
  const r = await authedFetch(`/api/buy/${encodeURIComponent(token)}`);
  if (r.status === 404) throw new Error('NOT_FOUND');
  if (!r.ok) throw await failure(r);
  return r.json();
}

export async function approveBuyIntent(token: string): Promise<{ buyUrl: string }> {
  const r = await authedFetch(`/api/buy/${encodeURIComponent(token)}/approve`, {
    method: 'POST',
  });
  if (!r.ok) throw httpError(`approve failed: ${r.status}`, r.status);
  return r.json();
}

/**
 * Close a buy intent. `purchasePrice` (with 'purchased' only) is what the
 * owner paid, per unit; without it the server records the price it armed at.
 */
export async function resolveBuyIntent(
  token: string,
  outcome: 'purchased' | 'not_completed',
  purchasePrice?: number,
): Promise<void> {
  const body = outcome === 'purchased' && purchasePrice !== undefined
    ? { outcome, purchase_price: purchasePrice }
    : { outcome };
  const r = await authedFetch(`/api/buy/${encodeURIComponent(token)}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw httpError(`resolve failed: ${r.status}`, r.status);
}

/** What everyone here has saved together (signed-in users only). */
export const getSavings = () => request<SavingsSummary>('/savings');

// Feedback (signed-in users; each sees only their own)
export type FeedbackStatus = 'submitted' | 'approved' | 'in_progress' | 'not_planned' | 'fixed';

export interface FeedbackItem {
  id: number;
  message: string;
  links: string[];
  page_path: string | null;
  status: FeedbackStatus;
  admin_note: string | null;
  fixed_in: string | null;
  created_at: string;
  updated_at: string;
  attachments: { file_id: string; width: number; height: number }[];
}

export function submitFeedback(body: {
  message: string;
  links: string[];
  page_path: string | null;
  /** Base64 image data, no data: prefix. */
  screenshots: string[];
}): Promise<{ id: number; status: FeedbackStatus }> {
  return request('/feedback', { method: 'POST', body: JSON.stringify(body) });
}

export async function listMyFeedback(): Promise<FeedbackItem[]> {
  const r = await request<{ feedback: FeedbackItem[] }>('/feedback');
  return r.feedback;
}

/**
 * Same-origin and cookie-checked: only the owner (or the admin) gets the image.
 * TODO(debt): an <img> can't renew an expired session, so an image that is the
 * first request after the access token expired shows broken until a reload
 * (see tasks/todo.md).
 */
export const feedbackAttachmentUrl = (fileId: string) => `${BASE}/feedback/attachments/${encodeURIComponent(fileId)}`;

// Feedback inbox (admin only, session cookie only)
export interface AdminFeedbackListItem {
  id: number;
  status: FeedbackStatus;
  preview: string;
  created_at: string;
  page_path: string | null;
  submitter: string;
}

export type FeedbackCounts = Record<FeedbackStatus, number>;

export interface AdminFeedbackList {
  counts: FeedbackCounts;
  total: number;
  items: AdminFeedbackListItem[];
}

export interface AdminFeedbackDetail {
  id: number;
  message: string;
  links: string[];
  page_path: string | null;
  status: FeedbackStatus;
  admin_note: string | null;
  fixed_in: string | null;
  created_at: string;
  updated_at: string;
  submitter: string;
  attachments: { file_id: string; width: number; height: number }[];
  events: { id: number; actor: string; from_status: FeedbackStatus | null; to_status: FeedbackStatus; at: string }[];
  /** The moves an admin may make from here. */
  allowed: FeedbackStatus[];
}

export function listAdminFeedback(opts: { status?: FeedbackStatus; limit?: number; offset?: number } = {}): Promise<AdminFeedbackList> {
  const q = new URLSearchParams();
  if (opts.status) q.set('status', opts.status);
  if (opts.limit !== undefined) q.set('limit', String(opts.limit));
  if (opts.offset !== undefined) q.set('offset', String(opts.offset));
  const qs = q.toString();
  return request(`/admin/feedback${qs ? `?${qs}` : ''}`);
}

// The audit log (admin only, read-only). Event names match server/src/audit/log.ts.
export const AUDIT_EVENTS = [
  'auth.login', 'auth.login_failed', 'auth.logout',
  'password.changed', 'password.admin_reset',
  'password_reset.approved', 'password_reset.denied', 'password_reset.link_used',
  'api_token.created', 'api_token.revoked', 'api_key.shared_refused',
  'app_key.created', 'app_key.revoked',
  'user.registered', 'invite.created', 'invite.used',
  'user.deactivated', 'user.reactivated', 'user.role_changed', 'user.deleted',
  'user.inactivity_reminded', 'user.paused', 'user.unpaused',
  'agent_key.created', 'agent_key.revoked', 'browser_box.store_resumed',
] as const;
export type AuditEvent = typeof AUDIT_EVENTS[number];

export interface AuditEntry {
  id: number;
  /** Stored UTC, "YYYY-MM-DD HH:MM:SS" without a zone. */
  created_at: string;
  actor_user_id: number | null;
  event: AuditEvent;
  target_type: 'user' | 'api_token' | 'app_key' | 'invite' | 'reset_request' | 'agent_key' | 'store' | null;
  target_id: number | null;
  ip: string | null;
  detail: string | null;
}

/** total comes with the first page (offset 0) only; later pages send null. */
export function listAudit(opts: { event?: AuditEvent; userId?: number; limit?: number; offset?: number } = {}): Promise<{ total: number | null; items: AuditEntry[] }> {
  const q = new URLSearchParams();
  if (opts.event) q.set('event', opts.event);
  if (opts.userId !== undefined) q.set('user_id', String(opts.userId));
  if (opts.limit !== undefined) q.set('limit', String(opts.limit));
  if (opts.offset !== undefined) q.set('offset', String(opts.offset));
  const qs = q.toString();
  return request(`/admin/audit${qs ? `?${qs}` : ''}`);
}

export async function getAdminFeedback(id: number): Promise<AdminFeedbackDetail> {
  const r = await request<{ feedback: AdminFeedbackDetail }>(`/admin/feedback/${id}`);
  return r.feedback;
}

// Feedback agent keys (admin only). The plain key comes back once, from create.
export interface AgentKeySummary {
  id: number;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface CreatedAgentKey {
  id: number;
  prefix: string;
  key: string;
}

export async function listAgentKeys(): Promise<AgentKeySummary[]> {
  const r = await request<{ keys: AgentKeySummary[] }>('/admin/feedback/agent-keys');
  return r.keys;
}

export function createAgentKey(): Promise<CreatedAgentKey> {
  return request('/admin/feedback/agent-keys', { method: 'POST' });
}

export async function revokeAgentKey(id: number): Promise<AgentKeySummary> {
  const r = await request<{ key: AgentKeySummary }>(`/admin/feedback/agent-keys/${id}/revoke`, { method: 'POST' });
  return r.key;
}

export async function setAdminFeedbackStatus(id: number, status: FeedbackStatus, note?: string): Promise<AdminFeedbackDetail> {
  const r = await request<{ feedback: AdminFeedbackDetail }>(`/admin/feedback/${id}/status`, {
    method: 'POST',
    body: JSON.stringify(note ? { status, note } : { status }),
  });
  return r.feedback;
}
