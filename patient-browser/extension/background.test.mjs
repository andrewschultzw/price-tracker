// background.js against a fake `chrome` and a fake worker. All data is made up.
import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';

const listeners = {};
const on = name => ({ addListener: fn => { listeners[name] = fn; } });
// Every storage call yields, as the real API does, so racing writers can
// interleave. setImmediate, so mocked setTimeout doesn't stall storage.
const yieldOnce = () => new Promise(r => setImmediate(r));

function fakeArea(backing) {
  return {
    get: async keys => {
      await yieldOnce();
      const out = {};
      for (const k of [].concat(keys)) out[k] = structuredClone(backing()[k]);
      return out;
    },
    set: async obj => {
      await yieldOnce();
      Object.assign(backing(), structuredClone(obj));
    },
  };
}

let stored;      // chrome.storage.local
const sessionStore = {}; // chrome.storage.session: one browser session for the whole file
let openTabs;    // tabId -> { url, active }
let nextTabId;
let pages;       // tabId -> what readPage returns
let workerCalls;
let workerReplies;

globalThis.chrome = {
  storage: { local: fakeArea(() => stored), session: fakeArea(() => sessionStore) },
  alarms: { create() {}, onAlarm: on('alarm') },
  runtime: { onInstalled: on('installed'), onStartup: on('startup'), getURL: p => `ext://${p}` },
  tabs: {
    create: async ({ url, active }) => {
      const id = nextTabId++;
      openTabs.set(id, { url, active });
      return { id };
    },
    update: async (id, props) => {
      if (!openTabs.has(id)) throw new Error(`No tab with id: ${id}.`);
      Object.assign(openTabs.get(id), props);
    },
    get: async id => {
      if (!openTabs.has(id)) throw new Error(`No tab with id: ${id}.`);
      return openTabs.get(id);
    },
    remove: async id => {
      if (!openTabs.delete(id)) throw new Error(`No tab with id: ${id}.`);
      await listeners.removed(id);
    },
    onUpdated: on('updated'),
    onRemoved: on('removed'),
  },
  webRequest: { onBeforeRequest: on('before'), onCompleted: on('completed') },
  scripting: { executeScript: async ({ target }) => [{ result: pages[target.tabId] }] },
};

let configState = 'ok'; // 'throws' | 'missing' while config.json can't be read
globalThis.fetch = async (url, init = {}) => {
  if (url === 'ext://config.json') {
    if (configState === 'throws') throw new TypeError('Failed to fetch');
    if (configState === 'missing') return new Response('not found', { status: 404 });
    return new Response(JSON.stringify({ workerUrl: 'http://worker.test', localKey: 'made-up-local-key' }));
  }
  const path = url.replace('http://worker.test', '');
  const body = init.body ? JSON.parse(init.body) : undefined;
  workerCalls.push({ method: init.method, path, key: init.headers['X-PB-Key'], body });
  const reply = workerReplies[`${init.method} ${path}`] ?? { status: 404 };
  return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), { status: reply.status });
};

const bg = await import('./background.js');
const { recaptureDue, RETRY_POST_MS } = await import('./lib.js');

const URL1 = 'https://store.example/p/1';
const PAGE1 = { html: '<html>made-up</html>', url: URL1, title: 'Bits' };

async function tabsMap() {
  return (await chrome.storage.local.get('tabs')).tabs ?? {};
}
async function lostMap() {
  return (await chrome.storage.local.get('lost')).lost ?? {};
}
function thisSession() {
  return sessionStore.sessionId;
}

/** Open a job through the extension, as the poll alarm would. */
async function openJob(jobId = 7, url = URL1) {
  workerReplies['GET /next'] = { status: 200, body: { job_id: jobId, url } };
  const before = new Set(Object.keys(await tabsMap()));
  await bg.openNext();
  const tabId = Number(Object.keys(await tabsMap()).find(k => !before.has(k)));
  pages[tabId] = { ...PAGE1, url };
  return tabId;
}

beforeEach(() => {
  stored = {};
  openTabs = new Map();
  nextTabId = 100;
  pages = {};
  workerCalls = [];
  workerReplies = { 'POST /gone': { status: 200, body: { ok: true } } };
});

afterEach(() => mock.timers.reset());

// First in the file: the extension keeps its config for the life of the
// service worker, so this has to run before anything loads it.
test('a config that could not be read is read again on the next poll', async () => {
  workerReplies['GET /next'] = { status: 204 };
  configState = 'throws';
  await assert.rejects(bg.openNext());
  configState = 'missing';
  await assert.rejects(bg.openNext(), /HTTP 404/);
  configState = 'ok';
  await bg.openNext();
  assert.ok(workerCalls.some(c => c.path === '/next'));
});

test('opens a job in front, in a tab it knows before the tab navigates', async () => {
  const tabId = await openJob();
  assert.equal(openTabs.get(tabId).url, URL1);
  assert.equal(openTabs.get(tabId).active, true);
  const entry = (await tabsMap())[tabId];
  assert.equal(entry.jobId, 7);
  assert.equal(entry.state, 'loading');
  assert.equal(entry.session, thisSession());
  assert.equal(workerCalls[0].key, 'made-up-local-key');
});

test('does not open a job while another is loading', async () => {
  await openJob();
  workerCalls = [];
  await bg.openNext();
  assert.equal(workerCalls.length, 0);
});

test('after a job is done, a waiting human check comes back to the front', async () => {
  const check = await openJob(7);
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: true } };
  await bg.capture(check, { withStatus: true });

  const job = await openJob(8, 'https://store.example/p/2');
  openTabs.get(check).active = false; // the new job took the front
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: false } };
  await bg.capture(job, { withStatus: true });

  assert.equal(openTabs.has(job), false);
  assert.equal(openTabs.get(check).active, true);
});

test('posts the page with its status; a finished page closes the tab without a give-back', async () => {
  const tabId = await openJob();
  listeners.completed({ frameId: 0, tabId, statusCode: 200 });
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: false } };
  await bg.capture(tabId, { withStatus: true });

  const post = workerCalls.find(c => c.path === '/page');
  assert.deepEqual(post.body, { job_id: 7, html: PAGE1.html, final_url: URL1, http_status: 200 });
  assert.equal(openTabs.has(tabId), false);
  assert.deepEqual(await tabsMap(), {});
  assert.ok(!workerCalls.some(c => c.path === '/gone'));
});

test('a loaded page is read after the dwell', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  const tabId = await openJob();
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: false } };
  await listeners.updated(tabId, { status: 'complete' }, { url: URL1 });
  assert.ok(!workerCalls.some(c => c.path === '/page'));
  mock.timers.tick(20_000);
  for (let i = 0; i < 50 && openTabs.has(tabId); i++) await yieldOnce();
  assert.ok(workerCalls.some(c => c.path === '/page'));
  assert.equal(openTabs.has(tabId), false);
});

test('a human check keeps the tab; a timed re-read leaves out the old status', async () => {
  const tabId = await openJob();
  listeners.completed({ frameId: 0, tabId, statusCode: 403 });
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: true } };
  await bg.capture(tabId, { withStatus: true });
  assert.equal((await tabsMap())[tabId].state, 'waiting');
  assert.equal(openTabs.has(tabId), true);

  // Five minutes on, the check cleared in place (no navigation).
  stored.tabs[tabId].lastCaptureAt = 0;
  workerCalls = [];
  await bg.recaptureDueTabs();
  const post = workerCalls.find(c => c.path === '/page');
  assert.equal(post.body.http_status, undefined);
});

test('a page the worker did not take is read and sent again', async () => {
  const tabId = await openJob();
  workerReplies['POST /page'] = { status: 502, body: { error: 'server error' } };
  await bg.capture(tabId, { withStatus: true });
  assert.equal((await tabsMap())[tabId].retry, true);
  assert.equal(openTabs.has(tabId), true);

  stored.tabs[tabId].lastCaptureAt = 0; // the retry wait has passed
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: false } };
  workerCalls = [];
  await bg.recaptureDueTabs();
  assert.ok(workerCalls.some(c => c.path === '/page'));
  assert.equal(openTabs.has(tabId), false);
});

test('the about:blank placeholder is never posted', async () => {
  const tabId = await openJob();
  pages[tabId] = { html: '<html></html>', url: 'about:blank', title: '' };
  workerCalls = [];
  await bg.capture(tabId, { withStatus: true });
  assert.equal(workerCalls.length, 0);
});

test('a tab Andy closes gives its job back', async () => {
  const tabId = await openJob();
  openTabs.delete(tabId);
  await listeners.removed(tabId);
  const g = workerCalls.find(c => c.path === '/gone');
  assert.deepEqual(g.body, { job_id: 7, reason: 'tab closed' });
  assert.deepEqual(await tabsMap(), {});
  assert.deepEqual(await lostMap(), {});
});

test('a give-back the worker could not pass on is sent again until it is taken', async () => {
  const tabId = await openJob();
  workerReplies['POST /gone'] = { status: 502, body: { error: 'could not give the job back' } };
  openTabs.delete(tabId);
  await listeners.removed(tabId);
  assert.deepEqual(await lostMap(), { 7: 'tab closed' });

  workerReplies['POST /gone'] = { status: 200, body: { ok: true } };
  workerCalls = [];
  await bg.flushLost();
  assert.equal(workerCalls.filter(c => c.path === '/gone').length, 1);
  assert.deepEqual(await lostMap(), {});
});

test('a tab lost without an event is found and given back', async () => {
  const tabId = await openJob();
  openTabs.delete(tabId); // no onRemoved
  await bg.forgetLostTabs();
  await bg.flushLost();
  const g = workerCalls.find(c => c.path === '/gone');
  assert.deepEqual(g.body, { job_id: 7, reason: 'tab lost' });
  assert.deepEqual(await tabsMap(), {});
});

test('after a browser restart, every remembered job is given back', async () => {
  stored.tabs = {
    3: { jobId: 7, session: 'earlier-session', state: 'waiting', status: 403, openedAt: 0, lastCaptureAt: 0, retry: false },
    4: { jobId: 8, session: 'earlier-session', state: 'loading', status: null, openedAt: 0, lastCaptureAt: null, retry: false },
  };
  await listeners.startup();
  const given = workerCalls.filter(c => c.path === '/gone').map(c => c.body.job_id).sort();
  assert.deepEqual(given, [7, 8]);
  assert.deepEqual(await tabsMap(), {});
});

test('a tab id reused from an earlier session is not taken for the old job', async () => {
  // The previous session had job 9 in tab 100; this session's new tab 100 is unrelated.
  stored.tabs = { 100: { jobId: 9, session: 'earlier-session', state: 'waiting', status: null, openedAt: 0, lastCaptureAt: 0, retry: false } };
  openTabs.set(100, { url: URL1, active: true });
  pages[100] = PAGE1;

  await bg.recaptureDueTabs();
  await bg.capture(100, { withStatus: true });
  await listeners.updated(100, { status: 'complete' }, { url: URL1 });
  assert.ok(!workerCalls.some(c => c.path === '/page'));

  await bg.forgetLostTabs(); // the tab "exists", but it isn't job 9's
  await bg.flushLost();
  assert.deepEqual(workerCalls.find(c => c.path === '/gone').body, { job_id: 9, reason: 'browser restarted' });
  assert.equal(openTabs.has(100), true); // the unrelated tab is left alone
});

test('a loading tab left from an earlier session does not hold up new jobs', async () => {
  stored.tabs = { 5: { jobId: 9, session: 'earlier-session', state: 'loading', status: null, openedAt: Date.now(), lastCaptureAt: null, retry: false } };
  const tabId = await openJob(7);
  assert.equal(openTabs.get(tabId).url, URL1);
});

test('concurrent listener updates do not overwrite each other', async () => {
  const a = await openJob();
  stored.tabs[200] = { jobId: 9, session: thisSession(), state: 'waiting', status: null, openedAt: 0, lastCaptureAt: 0, retry: false };
  openTabs.set(200, { url: URL1, active: false });

  listeners.completed({ frameId: 0, tabId: a, statusCode: 200 });
  openTabs.delete(200);
  await listeners.removed(200);

  const tabs = await tabsMap();
  assert.equal(tabs[a].status, 200);
  assert.equal(tabs[200], undefined);
});

test('records the page last seen in each job tab', async () => {
  const tabId = await openJob(7, 'https://store.example/p/1');
  assert.equal((await tabsMap())[tabId].url, 'https://store.example/p/1');
  // A redirect during the load: seen when the load completes.
  await listeners.updated(tabId, { status: 'complete' }, { url: 'https://www.store.example/p/1' });
  assert.equal((await tabsMap())[tabId].url, 'https://www.store.example/p/1');
  // The page moved on before it was read: seen at the read.
  pages[tabId] = { ...PAGE1, url: 'https://www.store.example/p/1?verified=1' };
  workerReplies['POST /page'] = { status: 200, body: { keep_tab: true } };
  await bg.capture(tabId, { withStatus: true });
  assert.equal((await tabsMap())[tabId].url, 'https://www.store.example/p/1?verified=1');
});

function earlierEntry(extra) {
  return { session: 'before-the-update', status: null, openedAt: Date.now(), lastCaptureAt: Date.now(), retry: false, ...extra };
}

test('after an in-place update, its still-open tabs are kept, not orphaned', async () => {
  stored.tabs = {
    300: earlierEntry({ jobId: 7, state: 'waiting', url: 'https://store.example/challenge' }),
    301: earlierEntry({ jobId: 8, state: 'loading', url: 'https://shop.example/p/9' }),
    302: earlierEntry({ jobId: 9, state: 'loading', url: 'https://shop.example/p/10' }),
  };
  openTabs.set(300, { url: 'https://store.example/challenge', status: 'complete' });
  openTabs.set(301, { url: 'https://shop.example/p/9', status: 'complete' });
  openTabs.set(302, { url: 'https://shop.example/p/10', status: 'loading' });

  await listeners.installed({ reason: 'update' });
  await bg.forgetLostTabs();
  await bg.flushLost();

  const tabs = await tabsMap();
  assert.ok(!workerCalls.some(c => c.path === '/gone'));
  assert.deepEqual([tabs[300].session, tabs[301].session, tabs[302].session], [thisSession(), thisSession(), thisSession()]);
  assert.equal(tabs[300].state, 'waiting');
  // A loaded tab whose dwell timer died with the old version is read again
  // after the retry wait, which serves as its dwell; not straight away.
  assert.equal(tabs[301].retry, true);
  assert.equal(recaptureDue(tabs[301], Date.now()), false);
  assert.equal(recaptureDue(tabs[301], Date.now() + RETRY_POST_MS), true);
  // A tab still loading is left to its own load-complete event.
  assert.equal(tabs[302].retry, false);
});

test('a tab that finishes loading while it is adopted is still read', async () => {
  stored.tabs = { 303: earlierEntry({ jobId: 10, state: 'loading', url: 'https://shop.example/p/11' }) };
  openTabs.set(303, { url: 'https://shop.example/p/11', status: 'loading' });
  const realGet = chrome.tabs.get;
  let calls = 0;
  chrome.tabs.get = async id => {
    const tab = { ...(await realGet(id)) };
    calls += 1;
    if (calls > 1) tab.status = 'complete'; // its load-complete event fired in between
    return tab;
  };
  try {
    await listeners.installed({ reason: 'update' });
    await bg.forgetLostTabs();
  } finally {
    chrome.tabs.get = realGet;
  }
  const e = (await tabsMap())[303];
  assert.equal(e.session, thisSession());
  assert.equal(e.retry, true);
});

test('adoption matches the page however its URL is spelled, or while it is still committing', async () => {
  stored.tabs = {
    304: earlierEntry({ jobId: 11, state: 'loading', url: 'https://shop.example' }),
    305: earlierEntry({ jobId: 12, state: 'loading', url: 'https://shop.example/p/12' }),
  };
  openTabs.set(304, { url: 'https://shop.example/', status: 'loading' }); // normalised by the browser
  openTabs.set(305, { url: 'about:blank', pendingUrl: 'https://shop.example/p/12', status: 'loading' });
  await listeners.installed({ reason: 'update' });
  await bg.forgetLostTabs();
  await bg.flushLost();
  assert.ok(!workerCalls.some(c => c.path === '/gone'));
  const tabs = await tabsMap();
  assert.equal(tabs[304].session, thisSession());
  assert.equal(tabs[305].session, thisSession());
});

test('a lost-tab sweep that starts during an update waits for the adoption', async () => {
  stored.tabs = { 300: earlierEntry({ jobId: 7, state: 'waiting', url: 'https://store.example/challenge' }) };
  openTabs.set(300, { url: 'https://store.example/challenge', status: 'complete' });
  const realGet = chrome.tabs.get;
  chrome.tabs.get = async id => { // a slow browser
    for (let i = 0; i < 20; i++) await yieldOnce();
    return realGet(id);
  };
  try {
    await listeners.installed({ reason: 'update' });
    await bg.forgetLostTabs(); // the poll alarm fires at the same moment
    await bg.flushLost();
  } finally {
    chrome.tabs.get = realGet;
  }
  assert.ok(!workerCalls.some(c => c.path === '/gone'));
  assert.equal((await tabsMap())[300].session, thisSession());
});

test('an update adopts only tabs that still show exactly the page last seen', async () => {
  stored.tabs = {
    300: earlierEntry({ jobId: 7, state: 'waiting', url: 'https://store.example/p/1' }),
    301: earlierEntry({ jobId: 8, state: 'waiting', url: 'https://shop.example/p/1' }),
    302: earlierEntry({ jobId: 9, state: 'waiting' }), // written by the previous version: no url
  };
  // 300 is gone; 301's id now shows another page on the same site (e.g. a
  // reused id after a browser restart); 302 has no url to match.
  openTabs.set(301, { url: 'https://shop.example/p/2', status: 'complete' });
  openTabs.set(302, { url: 'https://store.example/p/3', status: 'complete' });

  await listeners.installed({ reason: 'update' });
  await bg.forgetLostTabs();
  await bg.flushLost();

  const given = workerCalls.filter(c => c.path === '/gone').map(c => c.body.job_id).sort();
  assert.deepEqual(given, [7, 8, 9]);
  assert.deepEqual(await tabsMap(), {});
  assert.equal(openTabs.has(301), true); // tabs it can't vouch for are left alone
  assert.equal(openTabs.has(302), true);
});

test('a fresh install or a browser update adopts nothing', async () => {
  for (const reason of ['install', 'chrome_update']) {
    stored.tabs = { 300: earlierEntry({ jobId: 7, state: 'waiting', url: 'https://store.example/p/1' }) };
    openTabs.set(300, { url: 'https://store.example/p/1', status: 'complete' });
    workerCalls = [];
    await listeners.installed({ reason });
    await bg.forgetLostTabs(); // waits for any adoption first
    await bg.flushLost();
    assert.deepEqual(workerCalls.filter(c => c.path === '/gone').map(c => c.body.job_id), [7], reason);
    assert.deepEqual(await tabsMap(), {}, reason);
  }
});
