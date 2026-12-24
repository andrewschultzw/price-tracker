// client/src/lib/web-push.ts
import { subscribeWebPush, listWebPushDevices, deleteWebPushDevice, testWebPushDevice } from '../api';
import type { WebPushDevice } from '../types';

export type SubscriptionState =
  | 'unsupported'
  | 'permission-denied'
  | 'available'
  | 'enabled'
  | 'ios-needs-pwa'
  | 'ios-too-old';

const VAPID_PUBLIC = import.meta.env.VITE_VAPID_PUBLIC_KEY as string | undefined;

function urlBase64ToUint8Array(base64: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - base64.length % 4) % 4);
  const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(b64);
  const out = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
  return out;
}

/** An iPhone or iPad, in any browser. Newer iPads say they are a Mac; no Mac has a touch screen. */
export function isIOS(): boolean {
  const ua = navigator.userAgent;
  return /iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
}

/** Opened from its icon on the Home Screen (navigator.standalone is Safari's older name for it). */
function isStandalone(): boolean {
  return window.matchMedia('(display-mode: standalone)').matches
    || (navigator as Navigator & { standalone?: boolean }).standalone === true;
}

/** What to call the device in a sentence. */
export function deviceWord(): 'phone' | 'tablet' | 'computer' {
  const ua = navigator.userAgent;
  if (/iPhone|iPod/.test(ua) || (/Android/.test(ua) && /Mobile/.test(ua))) return 'phone';
  return isIOS() || /Android/.test(ua) ? 'tablet' : 'computer';
}

/** Whether this browser could have push at all, before asking for permission. */
export function pushSupport(): 'ok' | 'unsupported' | 'ios-needs-pwa' | 'ios-too-old' {
  // First: an iPhone or iPad only has push in an app on the Home Screen, so
  // in a tab the check below would say "unsupported" instead of how to get it.
  if (isIOS() && !isStandalone()) return 'ios-needs-pwa';
  if ('serviceWorker' in navigator && 'PushManager' in window) return 'ok';
  return isIOS() ? 'ios-too-old' : 'unsupported';
}

/** Whether this build can turn push on: it needs the server's public push key. */
export const buildHasPushKey = (): boolean => !!VAPID_PUBLIC;

export function registerSW(): void {
  if (!('serviceWorker' in navigator)) return;
  navigator.serviceWorker.register('/sw.js', { scope: '/' })
    .catch(err => console.warn('SW registration failed', err));
}

export async function getSubscriptionState(): Promise<SubscriptionState> {
  const support = pushSupport();
  if (support !== 'ok') return support;
  if (Notification.permission === 'denied') {
    return 'permission-denied';
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  return sub ? 'enabled' : 'available';
}

// localStorage key — used to remember the server-side subscription id for
// THIS browser's subscription, so unsubscribePush() can delete the row
// eagerly instead of waiting for natural 410 cleanup on the next alert.
const DEVICE_ID_LS_KEY = 'price-tracker:web-push-device-id';

/** How long turning push on waits for the service worker, which never gets ready if it couldn't be installed. */
export const SERVICE_WORKER_TIMEOUT_MS = 10_000;

function serviceWorkerReady(): Promise<ServiceWorkerRegistration> {
  let timer: ReturnType<typeof setTimeout>;
  const tooLong = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(
      () => reject(new Error("Notifications couldn't be set up in this browser. Reload the page, then try again.")),
      SERVICE_WORKER_TIMEOUT_MS,
    );
  });
  return Promise.race([navigator.serviceWorker.ready, tooLong]).finally(() => clearTimeout(timer));
}

export async function subscribePush(): Promise<WebPushDevice> {
  if (!VAPID_PUBLIC) {
    console.error('VITE_VAPID_PUBLIC_KEY is not set: this build has no push key');
    throw new Error("Browser notifications aren't set up on this server.");
  }
  const permission = await Notification.requestPermission();
  if (permission !== 'granted') {
    throw new Error('Your browser is blocking notifications from this site. Allow them in its settings, then try again.');
  }
  const reg = await serviceWorkerReady();
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC),
  });
  const json = sub.toJSON();
  const device = await subscribeWebPush({
    endpoint: json.endpoint!,
    keys: { p256dh: json.keys!.p256dh, auth: json.keys!.auth },
  });
  // Remember this device's row id so unsubscribePush() can delete it eagerly.
  try { localStorage.setItem(DEVICE_ID_LS_KEY, String(device.id)); } catch { /* private mode — fall back to 410 cleanup */ }
  return device;
}

/**
 * This browser's push subscription, if it has one. Uses getRegistration
 * (not `ready`, which never settles without a service worker) so sign-in
 * and logout never wait on it.
 */
async function browserSubscription(): Promise<PushSubscription | null> {
  if (!('serviceWorker' in navigator) || !('PushManager' in window)) return null;
  const reg = await navigator.serviceWorker.getRegistration();
  return reg ? reg.pushManager.getSubscription() : null;
}

/** The id push was turned on under in this browser, or null if it wasn't. */
export function storedDeviceId(): number | null {
  try {
    const cached = localStorage.getItem(DEVICE_ID_LS_KEY);
    const id = cached === null ? NaN : Number(cached);
    return Number.isInteger(id) ? id : null;
  } catch {
    return null;
  }
}

/**
 * A browser is shared: whoever turned on push here may not be who is
 * signed in now. If this browser's subscription isn't one of the signed-in
 * user's devices (its stored device id isn't in their list, or no id is
 * stored), unsubscribe it in the browser, so the previous user's alerts
 * stop arriving here and the settings page offers "Enable". The previous
 * user's row is removed by the server when their next push finds the
 * endpoint gone. Nobody is subscribed without turning push on themselves.
 * Call after sign-in and before showing push settings. Returns true if it
 * unsubscribed. Throws if the device list can't be read (nothing changed).
 */
export async function dropOtherUsersSubscription(): Promise<boolean> {
  const sub = await browserSubscription();
  if (!sub) return false;
  const id = storedDeviceId();
  if (id !== null) {
    const devices = await listWebPushDevices();
    if (devices.some(d => d.id === id)) return false;
  }
  // Read both again: while the list loaded, this tab or another may have
  // turned push on for the signed-in user (a new subscription and id).
  // Then leave it alone.
  const now = await browserSubscription();
  if (!now || now.endpoint !== sub.endpoint || storedDeviceId() !== id) return false;
  await now.unsubscribe();
  try { localStorage.removeItem(DEVICE_ID_LS_KEY); } catch { /* localStorage unavailable: nothing stored */ }
  return true;
}

/** How long logging out waits for turning push off before going on. */
export const LOGOUT_DEVICE_DELETE_TIMEOUT_MS = 4000;

/**
 * Turn off push on this browser and delete its device row. With a timeout
 * (logging out), every step gives up once that many ms have passed in
 * total, so nothing that hangs (the browser's unsubscribe, the delete, or a
 * session renewal the delete waits on) can keep the user from logging out.
 */
export async function unsubscribePush(opts: { timeoutMs?: number } = {}): Promise<void> {
  const { timeoutMs } = opts;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const gaveUp = timeoutMs === undefined ? null : new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`Gave up turning push off after ${timeoutMs} ms`));
    }, timeoutMs);
  });
  // Promise.race also handles a step that fails after the deadline.
  const bounded = <T,>(step: Promise<T>): Promise<T> => (gaveUp ? Promise.race([step, gaveUp]) : step);
  try {
    const sub = await bounded(browserSubscription());
    if (sub) await bounded(sub.unsubscribe());
    // Eagerly delete the server-side row using the cached device id from
    // subscribePush(). If localStorage was cleared (private browsing,
    // manual clear, fresh install), we fall back to natural 410 cleanup
    // on the next push attempt — eventually consistent.
    const id = storedDeviceId();
    if (id !== null) {
      try {
        await bounded(deleteWebPushDevice(id, controller.signal));
      } catch (err) {
        // 404: already gone, or another user's. Anything else (giving up
        // included) is logged; the server still deletes the row when the
        // next push to it fails.
        if ((err as { status?: number }).status !== 404) console.warn("Couldn't delete this browser's push device", err);
      }
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  try { localStorage.removeItem(DEVICE_ID_LS_KEY); } catch { /* localStorage unavailable — server row will be cleaned via 410 */ }
}

/** Send a test notification to this browser. Throws with what to tell the user when it can't be sent. */
export async function testThisDevice(): Promise<void> {
  const id = storedDeviceId();
  const result = id === null ? null : await testWebPushDevice(id).catch(err => {
    if ((err as { status?: number }).status === 404) return null; // removed, maybe from another device
    throw err;
  });
  if (result === null) throw new Error('Notifications are no longer on for this device. Turn them on again.');
  if (!result.success) throw new Error(result.error ?? 'The test could not be sent. Please try again later.');
}

export async function getDevices(): Promise<WebPushDevice[]> {
  return listWebPushDevices();
}

export async function removeDevice(id: number): Promise<void> {
  return deleteWebPushDevice(id);
}
