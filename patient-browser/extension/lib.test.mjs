import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dwellMs, isOpenableUrl, recaptureDue, loadingStale, pagePayload, RECAPTURE_EVERY_MS, RETRY_POST_MS, LOADING_GIVE_UP_MS } from './lib.js';

test('dwell is 8-20 seconds', () => {
  assert.equal(dwellMs(() => 0), 8_000);
  assert.equal(dwellMs(() => 0.999999), 19_999);
});

test('opens only http(s) URLs', () => {
  assert.equal(isOpenableUrl('https://store.example/p/1'), true);
  assert.equal(isOpenableUrl('http://store.example/p/1'), true);
  assert.equal(isOpenableUrl('javascript:alert(1)'), false);
  assert.equal(isOpenableUrl('file:///etc/passwd'), false);
  assert.equal(isOpenableUrl('chrome://settings'), false);
  assert.equal(isOpenableUrl(undefined), false);
});

test('a waiting tab is re-read every few minutes, a loading one is not', () => {
  assert.equal(recaptureDue({ state: 'waiting', lastCaptureAt: 0 }, RECAPTURE_EVERY_MS), true);
  assert.equal(recaptureDue({ state: 'waiting', lastCaptureAt: 1 }, RECAPTURE_EVERY_MS), false);
  assert.equal(recaptureDue({ state: 'loading', lastCaptureAt: 0 }, RECAPTURE_EVERY_MS * 10), false);
});

test('a page the worker did not take is retried after a short wait, loading or waiting', () => {
  assert.equal(recaptureDue({ state: 'loading', retry: true, lastCaptureAt: 0 }, RETRY_POST_MS), true);
  assert.equal(recaptureDue({ state: 'loading', retry: true, lastCaptureAt: 1 }, RETRY_POST_MS), false);
  assert.equal(recaptureDue({ state: 'waiting', retry: true, lastCaptureAt: 0 }, RETRY_POST_MS), true);
});

test('a tab stuck loading is given up after a few minutes; a waiting one is not', () => {
  assert.equal(loadingStale({ state: 'loading', openedAt: 0 }, LOADING_GIVE_UP_MS), true);
  assert.equal(loadingStale({ state: 'loading', openedAt: 1 }, LOADING_GIVE_UP_MS), false);
  assert.equal(loadingStale({ state: 'waiting', openedAt: 0 }, LOADING_GIVE_UP_MS * 100), false);
});

test('the payload carries the status only when known', () => {
  const page = { html: '<html></html>', url: 'https://store.example/p/1', title: 't' };
  assert.deepEqual(pagePayload(7, page, 200), { job_id: 7, html: '<html></html>', final_url: 'https://store.example/p/1', http_status: 200 });
  assert.deepEqual(pagePayload(7, page, undefined), { job_id: 7, html: '<html></html>', final_url: 'https://store.example/p/1' });
});
