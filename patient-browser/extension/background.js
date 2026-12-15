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
 * didn't open. When one of its tabs goes away (Andy closed it, it was lost,
 * the browser restarted) it tells the worker, which gives the job back; it
 * keeps telling it until the worker confirms. config.json (written at
 * deploy, not in git) holds the worker address and the shared local key.
 */
import { dwellMs, isOpenableUrl, recaptureDue, loadingStale, pagePayload, readPage } from './lib.js';

const POLL_ALARM = 'poll';

// In storage.local, so they outlive a browser restart:
//   tabs: { [tabId]: { jobId, session, state: 'loading'|'waiting', status, openedAt, lastCaptureAt, retry } }
//   lost: { [jobId]: reason }   jobs whose tab is gone, until the worker confirms the give-back
// Tab ids restart with each browser session, so every entry carries the
// session it belongs to; an entry from an earlier session is never matched
// to a tab of this one.
const store = chrome.storage.local;

let queue = Promise.resolve();
/** Read-modify-write the tabs and lost maps, one change at a time:
 *  listeners run concurrently and would otherwise overwrite each other. */
function withTabs(fn) {
  const run = queue.then(async () => {
    const got = await store.get(['tabs', 'lost']);
    const tabs = got.tabs ?? {};
    const lost = got.lost ?? {};
    const result = await fn(tabs, lost);
    await store.set({ tabs, lost });
    return result;
  });
  queue = run.catch(() => undefined); // keep the queue moving; the caller gets the error from `run`
  return run;
}

let sessionPromise;
/** An id for this browser session (storage.session is cleared on restart). */
function session() {
  sessionPromise ??= (async () => {
    const { sessionId } = await chrome.storage.session.get('sessionId');
    if (sessionId) return sessionId;
    const id = crypto.randomUUID();
    await chrome.storage.session.set({ sessionId: id });
    return id;
  })();
  return sessionPromise;
}

/** This session's entries only. */
function mine(tabs, sid) {
  return Object.entries(tabs).filter(([, e]) => e.session === sid);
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

/** Send every lost job to the worker's /gone; keep the ones it didn't take. */
export async function flushLost() {
  const lost = await withTabs((_tabs, l) => ({ ...l }));
  for (const [jobId, reason] of Object.entries(lost)) {
    let ok = false;
    try {
      const res = await worker('POST', '/gone', { job_id: Number(jobId), reason });
      ok = res.status === 200;
      if (!ok) console.error('patient browser: worker did not take a lost tab; will retry', { jobId, reason, status: res.status });
    } catch (err) {
      console.error('patient browser: could not tell the worker a tab is gone; will retry', { jobId, reason, err: String(err) });
    }
    if (ok) {
      await withTabs((_tabs, l) => {
        delete l[jobId];
      });
    }
  }
}

function ensureAlarm() {
  chrome.alarms.create(POLL_ALARM, { periodInMinutes: 0.5 });
}
chrome.runtime.onInstalled.addListener(ensureAlarm);
chrome.runtime.onStartup.addListener(async () => {
  ensureAlarm();
  try {
    await forgetLostTabs(); // the last session's tabs are all gone
    await flushLost();
  } catch (err) {
    console.error('patient browser startup cleanup failed', err);
  }
});

chrome.alarms.onAlarm.addListener(async alarm => {
  if (alarm.name !== POLL_ALARM) return;
  try {
    await forgetLostTabs();
    await flushLost();
    await recaptureDueTabs();
    await openNext();
  } catch (err) {
    console.error('patient browser poll failed', err);
  }
});

export async function openNext() {
  const sid = await session();
  const now = Date.now();
  const stale = await withTabs(tabs => {
    const found = [];
    for (const [tabId, entry] of mine(tabs, sid)) {
      if (loadingStale(entry, now)) {
        found.push([Number(tabId), entry.jobId]);
        delete tabs[tabId];
      }
    }
    return found;
  });
  for (const [tabId, jobId] of stale) {
    // The worker has already given the job back (its load timeout is shorter).
    console.warn('patient browser: closing a tab that never finished loading', { tabId, jobId });
    await closeTab(tabId);
  }

  const loading = await withTabs(tabs => mine(tabs, sid).some(([, t]) => t.state === 'loading'));
  if (loading) return; // one at a time
  const res = await worker('GET', '/next');
  if (res.status === 204) return;
  if (res.status !== 200) {
    console.error('patient browser: asking the worker for work failed', { status: res.status });
    return;
  }
  const { job_id: jobId, url } = res.body ?? {};
  if (!Number.isInteger(jobId) || !isOpenableUrl(url)) {
    console.error('patient browser: refusing a job it cannot open', res.body);
    return;
  }
  // Register the tab before it navigates, so no load event comes before we
  // know the tab. It opens in front: a hidden tab is throttled and some
  // prices only render when visible. A waiting human check comes back to
  // the front when this page is done.
  const tab = await chrome.tabs.create({ url: 'about:blank', active: true });
  await withTabs(tabs => {
    tabs[tab.id] = { jobId, session: sid, state: 'loading', status: null, openedAt: Date.now(), lastCaptureAt: null, retry: false };
  });
  try {
    await chrome.tabs.update(tab.id, { url });
  } catch (err) {
    console.error('patient browser: could not open a job', { jobId, err: String(err) });
    await withTabs((tabs, lost) => {
      delete tabs[tab.id];
      lost[jobId] = 'could not open the page';
    });
    await closeTab(tab.id);
    await flushLost();
  }
}

/** Entries whose tab is gone without an onRemoved we saw: tabs from an
 *  earlier browser session, or closed while the service worker restarted. */
export async function forgetLostTabs() {
  const sid = await session();
  const known = await withTabs(tabs => ({ ...tabs }));
  for (const [tabId, entry] of Object.entries(known)) {
    let reason = null;
    if (entry.session !== sid) {
      reason = 'browser restarted';
    } else {
      try {
        await chrome.tabs.get(Number(tabId));
      } catch {
        reason = 'tab lost'; // tabs.get rejects for a tab that no longer exists
      }
    }
    if (!reason) continue;
    await withTabs((tabs, lost) => {
      if (tabs[tabId]?.jobId !== entry.jobId || tabs[tabId]?.session !== entry.session) return;
      delete tabs[tabId];
      lost[entry.jobId] = reason;
    });
  }
}

export async function recaptureDueTabs() {
  const sid = await session();
  const now = Date.now();
  const due = await withTabs(tabs => mine(tabs, sid).filter(([, e]) => recaptureDue(e, now)));
  // A loading tab's retry is still the page its status belongs to; a timed
  // re-read of a waiting tab may not be (the check can clear in place).
  for (const [tabId, entry] of due) await capture(Number(tabId), { withStatus: entry.state === 'loading' });
}

/** Update this session's entry for a tab, if there is one. */
async function updateEntry(tabId, change) {
  const sid = await session();
  return withTabs(tabs => {
    const e = tabs[tabId];
    if (e?.session === sid) change(e);
  });
}

// The main document's HTTP status (observe only; nothing is changed).
chrome.webRequest.onBeforeRequest.addListener(
  details => {
    if (details.frameId !== 0) return;
    updateEntry(details.tabId, e => { e.status = null; })
      .catch(err => console.error('patient browser: status reset failed', err));
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);
chrome.webRequest.onCompleted.addListener(
  details => {
    if (details.frameId !== 0) return;
    updateEntry(details.tabId, e => { e.status = details.statusCode; })
      .catch(err => console.error('patient browser: status update failed', err));
  },
  { urls: ['<all_urls>'], types: ['main_frame'] },
);

chrome.tabs.onUpdated.addListener(async (tabId, info, tab) => {
  if (info.status !== 'complete' || !isOpenableUrl(tab?.url)) return; // not the about:blank placeholder
  const sid = await session();
  const known = await withTabs(tabs => tabs[tabId]?.session === sid);
  if (!known) return;
  // The service worker stays alive well past the dwell after an event.
  setTimeout(() => {
    capture(tabId, { withStatus: true }).catch(err => console.error('patient browser capture failed', err));
  }, dwellMs());
});

chrome.tabs.onRemoved.addListener(async tabId => {
  const sid = await session();
  // Tabs the extension closes itself are dropped from the map first.
  const lostOne = await withTabs((tabs, lost) => {
    const e = tabs[tabId];
    if (e?.session !== sid) return false;
    delete tabs[tabId];
    lost[e.jobId] = 'tab closed';
    return true;
  });
  if (lostOne) await flushLost();
});

/** Read a tab and hand the page to the worker. */
export async function capture(tabId, { withStatus }) {
  const sid = await session();
  const entry = await withTabs(tabs => (tabs[tabId]?.session === sid ? { ...tabs[tabId] } : null));
  if (!entry) return;
  const markRetry = () => updateEntry(tabId, e => {
    e.retry = true;
    e.lastCaptureAt = Date.now();
  });

  let page;
  try {
    const [result] = await chrome.scripting.executeScript({ target: { tabId }, func: readPage });
    page = result?.result;
  } catch (err) {
    console.error('patient browser could not read a tab', { tabId, jobId: entry.jobId, err: String(err) });
    await markRetry();
    return;
  }
  if (!page || !isOpenableUrl(page.url)) return; // still the placeholder, or an error page
  await updateEntry(tabId, e => { e.lastCaptureAt = Date.now(); });

  let res;
  try {
    res = await worker('POST', '/page', pagePayload(entry.jobId, page, withStatus ? (entry.status ?? undefined) : undefined));
  } catch (err) {
    console.error('patient browser: could not post a page to the worker', { tabId, jobId: entry.jobId, err: String(err) });
    await markRetry();
    return;
  }
  if (res.status !== 200) {
    console.error('patient browser: the worker did not take a page; will retry', { tabId, jobId: entry.jobId, status: res.status });
    await markRetry();
    return;
  }

  const { close, waitingTab } = await withTabs(tabs => {
    const e = tabs[tabId];
    if (!e || e.jobId !== entry.jobId || e.session !== sid) return { close: false };
    e.retry = false;
    if (res.body?.keep_tab) {
      e.state = 'waiting';
      return { close: false };
    }
    delete tabs[tabId];
    const waiting = mine(tabs, sid).find(([, t]) => t.state === 'waiting');
    return { close: true, waitingTab: waiting ? Number(waiting[0]) : null };
  });
  if (!close) return;
  await closeTab(tabId);
  if (waitingTab !== null) {
    try {
      await chrome.tabs.update(waitingTab, { active: true }); // back to the check Andy may be solving
    } catch (err) {
      console.info('patient browser: could not bring a waiting check to the front', waitingTab, String(err));
    }
  }
}

async function closeTab(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch (err) {
    // Usually Andy closed it already; worth a line either way.
    console.info('patient browser: tab already gone', tabId, String(err));
  }
}
