/**
 * Companion extension for the patient browser (an ordinary Chromium, no
 * automation flags, no debugging port). Every 30 s it asks the local worker
 * for a page to open, opens it in a normal tab, lets it sit 8-20 s after it
 * loads, reads the rendered page, and posts it to the worker. The worker
 * (via price-tracker) says whether to keep the tab: a human check stays
 * open for Andy in the remote view; the tab is read again after each
 * navigation and every few minutes until the check clears.
 *
 * It opens only URLs the worker hands it, and does nothing to tabs it
 * didn't open. config.json (written at deploy, not in git) holds the
 * worker address and the shared local key.
 */
import { dwellMs, isOpenableUrl, recaptureDue, loadingStale, pagePayload, readPage } from './lib.js';

const POLL_ALARM = 'poll';

/** Tabs this extension opened: { [tabId]: { jobId, state: 'loading'|'waiting', status, lastCaptureAt } } */
async function getTabs() {
  return (await chrome.storage.session.get('tabs')).tabs ?? {};
}
async function setTabs(tabs) {
  await chrome.storage.session.set({ tabs });
}

let configPromise;
function config() {
  configPromise ??= fetch(chrome.runtime.getURL('config.json')).then(r => r.json());
  return configPromise;
}

async function worker(method, path, body) {
  const { workerUrl, localKey } = await config();
  const res = await fetch(`${workerUrl}${path}`, {
    method,
    headers: { 'X-PB-Key': localKey, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : undefined };
}

function ensureAlarm() {
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(ensureAlarm);

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== POLL_ALARM) return;
  try {
    await recaptureWaitingTabs();
    await openNext();
  } catch (err) {
    console.error('patient browser poll failed', err);
  }
});

async function openNext() {
  const tabs = await getTabs();
  for (const [tabId, entry] of Object.entries(tabs)) {
    if (loadingStale(entry, Date.now())) {
      console.warn('patient browser: closing a tab that never finished loading', { tabId, jobId: entry.jobId });
      delete tabs[tabId];
      await setTabs(tabs);
      await closeTab(Number(tabId));
    }
  }
  if (Object.values(tabs).some(t => t.state === 'loading')) return; // one at a time
  const res = await worker('GET', '/next');
  if (res.status !== 200) return;
  const { job_id: jobId, url } = res.body;
  if (!Number.isInteger(jobId) || !isOpenableUrl(url)) {
    console.error('patient browser: refusing a job it cannot open', res.body);
    return;
  }
  const tab = await chrome.tabs.create({ url, active: true });
  tabs[tab.id] = { jobId, state: 'loading', status: null, openedAt: Date.now(), lastCaptureAt: null };
  await setTabs(tabs);
}

async function recaptureWaitingTabs() {
  const tabs = await getTabs();
  const now = Date.now();
  for (const [tabId, entry] of Object.entries(tabs)) {
    if (recaptureDue(entry, now)) await capture(Number(tabId));
  }
}

// The main document's HTTP status (observe only; nothing is changed).
chrome.webRequest.onCompleted.addListener(
  async details => {
    if (details.frameId !== 0) return;
    const tabs = await getTabs();
    const entry = tabs[details.tabId];
    if (!entry) return;
    entry.status = details.statusCode;
    await setTabs(tabs);
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.tabs.onUpdated.addListener(async (tabId, info) => {
  if (info.status !== 'complete') return;
  const tabs = await getTabs();
  if (!tabs[tabId]) return;
  // The service worker stays alive well past the dwell after an event.
  setTimeout(() => {
    capture(tabId).catch(err => console.error('patient browser capture failed', err));
  }, dwellMs());
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const tabs = await getTabs();
  if (!tabs[tabId]) return;
  delete tabs[tabId];
  await setTabs(tabs);
});

async function capture(tabId) {
  const tabs = await getTabs();
  const entry = tabs[tabId];
  if (!entry) return;
  let page;
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: readPage });
    page = result?.result;
  } catch (err) {
    console.error('patient browser could not read a tab', tabId, err);
    return; // a later navigation or recapture tries again
  }
  if (!page) return;
  entry.lastCaptureAt = Date.now();
  await setTabs(tabs);

  const res = await worker('POST', '/page', pagePayload(entry.jobId, page, entry.status ?? undefined));
  if (res.status >= 500) return; // the worker keeps the job; try again later
  const latest = await getTabs();
  if (!latest[tabId]) return;
  if (res.body?.keep_tab) {
    latest[tabId].state = 'waiting';
    await setTabs(latest);
    return;
  }
  delete latest[tabId];
  await setTabs(latest);
  await closeTab(tabId);
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch (err) {
    // Usually Andy closed it already; worth a line either way.
    console.info('patient browser: tab already gone', tabId, String(err));
  }
}
