import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import * as api from '../api';
import type { StoreChecks, StoreProblem, Tracker, TrackerPriceStats, TrackerUrl } from '../types';
import TrackerDetail from './TrackerDetail';

// An item that can't be checked says why and what to do. Made-up data only.
vi.mock('../api');
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, email: 'dana@household.example' } }) }));
vi.mock('../components/PriceChart', () => ({ default: () => <div>the chart</div> }));

const KETTLE = {
  id: 7, name: 'Made-up kettle', url: 'https://shop.example/kettle', normalized_url: null, threshold_price: 50,
  check_interval_minutes: 360, css_selector: null, last_price: 40, last_checked_at: '2026-01-02 14:00:00', last_error: 'raw detail',
  consecutive_failures: 3, status: 'error', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00', low_alert_mode: 'all',
} as unknown as Tracker;
const GONE: StoreProblem = { kind: 'listing_gone', needs_you: true, retries: true, next_check_at: new Date(Date.now() + 3 * 86_400_000).toISOString() };
const SLOW: StoreProblem = { ...GONE, kind: 'timeout', needs_you: false };
const store = (id: number, problem: StoreProblem | null, more: Partial<TrackerUrl> = {}) => ({
  id, tracker_id: 7, url: `https://shop${id}.example/kettle`, position: id - 1, last_price: 40, last_checked_at: null,
  last_error: problem ? 'raw detail' : null, consecutive_failures: problem ? 3 : 0, status: problem ? 'dormant' : 'active', problem,
  condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00', ...more,
}) as TrackerUrl;

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(api.getPriceHistory).mockResolvedValue([]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({});
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.getOverlap).mockResolvedValue(null as never);
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 });
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null);
  const win = { min: 40, median: 58, max: 60, points: 30 };
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue({
    span_days: 1, windows: { w30: win, w90: win, w365: win, all: win }, suggested_threshold: null,
    threshold_staleness: null, days_compared_90d: null, low_alert_mode: 'all',
  } as TrackerPriceStats);
});
afterEach(() => { vi.restoreAllMocks(); });

async function show(item: Partial<Tracker>, stores: TrackerUrl[]) {
  vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, ...item });
  vi.mocked(api.getTrackerUrls).mockResolvedValue(stores);
  render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Link to="/tracker/8">other item</Link>
      <Routes><Route path="/tracker/:id" element={<TrackerDetail />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Made-up kettle' });
}
const ran = (store_checks: StoreChecks) => ({ store_checks }) as unknown as Awaited<ReturnType<typeof api.checkTracker>>;
const notice = () => screen.getByRole('region', { name: "Why this item can't be checked" });
const buttons = (el: HTMLElement) => within(el).queryAllByRole('button').map(b => b.textContent);

describe('an item with one store', () => {
  it('says what happened and offers what helps; none of our own terms anywhere', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    expect(notice()).toHaveTextContent(/This page is gone from the store\. Paste a new link if it moved\. We'll look again on .+ at .+\./);
    expect(buttons(notice())).toEqual(['Paste a new link', 'Try now', 'Stop tracking']);
    expect(document.body.textContent).not.toMatch(/dormant|raw detail/i);
  });

  it('comes before the question about alerts', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({});
    vi.mocked(api.listWebPushDevices).mockResolvedValue([]);
    vi.mocked(api.getAlertChoices).mockResolvedValue({ email: true, push: false, email_from: null });
    await show({ problem: GONE }, [store(1, GONE)]);
    const question = await screen.findByRole('heading', { name: 'Want to hear when the price drops?' });
    expect(notice().compareDocumentPosition(question) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('"Stop tracking" pauses it and deletes nothing', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    vi.mocked(api.updateTracker).mockResolvedValue({} as Tracker);
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, status: 'paused', problem: null });
    vi.mocked(api.getTrackerUrls).mockResolvedValue([store(1, null, { status: 'dormant', last_error: 'raw detail' })]);
    fireEvent.click(within(notice()).getByRole('button', { name: 'Stop tracking' }));
    expect((await screen.findAllByRole('button', { name: 'Resume' }))[0]).toBeInTheDocument();
    expect(api.updateTracker).toHaveBeenCalledWith(7, { status: 'paused' });
    expect(api.deleteTracker).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: "Why this item can't be checked" })).toBeNull();
    expect(screen.getByText('Not checked')).toBeInTheDocument();
  });

  it('"Try now" says that it still fails, or that the check could not run', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    vi.mocked(api.checkTracker).mockResolvedValueOnce(ran({ 1: 'failed' }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent("We tried just now, and it still didn't work."));
    vi.mocked(api.checkTracker).mockRejectedValueOnce(new Error('made-up'));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent("Couldn't run the check."));
  });

  it('"Try now" claims nothing when the result could not be loaded', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'failed' }));
    vi.mocked(api.getTracker).mockRejectedValue(new Error('made-up'));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    expect(await screen.findByText(/this page may be out of date/)).toBeInTheDocument();
    await waitFor(() => expect(within(notice()).getByRole('button', { name: 'Try now' })).toBeEnabled());
    expect(within(notice()).getByRole('status')).toBeEmptyDOMElement();
  });

  it('a store the patient browser reads: the result comes later', async () => {
    await show({ problem: GONE }, [store(1, GONE, { fetch_via: 'browser_box' })]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'asked' }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent("We've asked for a check."));
  });

  it('"Try now" does not claim a try that was put off', async () => {
    await show({ problem: SLOW }, [store(1, SLOW)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'put_off' }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent('asked us to slow down'));
  });

  it('"Try now" is off while it runs, and says so when it worked', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    let done!: (v: ReturnType<typeof ran>) => void;
    vi.mocked(api.checkTracker).mockReturnValue(new Promise(r => { done = r; }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    expect(within(notice()).getByRole('button', { name: 'Trying...' })).toBeDisabled();
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, status: 'active', problem: null });
    vi.mocked(api.getTrackerUrls).mockResolvedValue([store(1, null)]);
    done(ran({ 1: 'read' }));
    await waitFor(() => expect(screen.getByRole('status', { name: 'Last check' })).toHaveTextContent('We tried just now, and it worked.'));
    expect(screen.queryByRole('region', { name: "Why this item can't be checked" })).toBeNull();
  });

  it('a check of one item says nothing on another', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    let fail!: (e: Error) => void;
    vi.mocked(api.checkTracker).mockReturnValue(new Promise((_, r) => { fail = r; }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, id: 8, name: 'Made-up lamp', problem: GONE });
    fireEvent.click(screen.getByRole('link', { name: 'other item' }));
    await screen.findByRole('heading', { name: 'Made-up lamp' });
    expect(within(notice()).getByRole('button', { name: 'Try now' })).toBeEnabled();
    fail(new Error('made-up'));
    await waitFor(() => expect(console.error).toHaveBeenCalled());
    expect(within(notice()).getByRole('status')).toBeEmptyDOMElement();
  });

  it('a late answer for one item leaves the check of another alone', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    let first!: (v: ReturnType<typeof ran>) => void;
    vi.mocked(api.checkTracker).mockReturnValueOnce(new Promise(r => { first = r; }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, id: 8, name: 'Made-up lamp', problem: GONE });
    fireEvent.click(screen.getByRole('link', { name: 'other item' }));
    await screen.findByRole('heading', { name: 'Made-up lamp' });
    vi.mocked(api.checkTracker).mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    const loads = vi.mocked(api.getTracker).mock.calls.length;
    first(ran({ 1: 'failed' }));
    await new Promise(r => setTimeout(r, 20));
    expect(within(notice()).getByRole('button', { name: 'Trying...' })).toBeDisabled();
    // Nor is this one read again for it.
    expect(vi.mocked(api.getTracker).mock.calls).toHaveLength(loads);
  });

  it('a result is old news once the item was stopped and resumed', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'failed' }));
    vi.mocked(api.updateTracker).mockResolvedValue({} as Tracker);
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent('We tried just now'));
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, status: 'paused', problem: null });
    fireEvent.click(within(notice()).getByRole('button', { name: 'Stop tracking' }));
    const resume = (await screen.findAllByRole('button', { name: 'Resume' }))[0];
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, problem: GONE });
    fireEvent.click(resume);
    await waitFor(() => expect(within(notice()).getByRole('status')).toBeEmptyDOMElement());
  });

  it('says nothing about a store added after the check', async () => {
    await show({ problem: GONE }, [store(1, GONE)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'failed' }));
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent('We tried just now'));
    const both = [store(1, GONE), store(2, null)];
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, status: 'active', problem: null, stores_needing_you: 1 });
    vi.mocked(api.getTrackerUrls).mockResolvedValue(both);
    vi.mocked(api.addTrackerUrl).mockResolvedValue(both);
    fireEvent.change(screen.getByLabelText("Link to another store's page"), { target: { value: 'https://shop2.example/kettle' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add store' }));
    const row = (await screen.findByText('shop2.example')).closest('tr')!;
    expect(row).toHaveTextContent('Active');
    expect(document.body.textContent).not.toMatch(/slow down/);
  });

  it('a paused item checked by hand says that it failed', async () => {
    const failed = store(1, null, { last_error: 'raw detail', consecutive_failures: 1 });
    await show({ status: 'paused', problem: null }, [failed]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'failed' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(screen.getByRole('status', { name: 'Last check' })).toHaveTextContent("it still didn't work"));
  });

  it('a working store that fails a check by hand: says so, and nothing else changes', async () => {
    await show({ status: 'active', problem: null }, [store(1, null)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'failed' }));
    vi.mocked(api.getTrackerUrls).mockResolvedValue([store(1, null, { last_error: "The last check you asked for didn't work." })]);
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(screen.getByRole('status', { name: 'Last check' })).toHaveTextContent("We tried just now, and it didn't work."));
    expect(screen.getByText("The last check you asked for didn't work.")).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: "Why this item can't be checked" })).toBeNull();
  });

  it('a working store whose scheduled check was joined and failed: not "still"', async () => {
    await show({ status: 'active', problem: null }, [store(1, null)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'failed' }));
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, problem: SLOW });
    vi.mocked(api.getTrackerUrls).mockResolvedValue([store(1, SLOW)]);
    fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
    await waitFor(() => expect(within(notice()).getByRole('status')).toHaveTextContent("We tried just now, and it didn't work."));
  });

  it('"Add a store", where every store fails, goes to the link field', async () => {
    await show({ problem: GONE, stores_needing_you: 2 }, [store(1, GONE), store(2, GONE)]);
    fireEvent.click(within(notice()).getByRole('button', { name: 'Add a store' }));
    expect(screen.getByLabelText("Link to another store's page")).toHaveFocus();
  });

  it('asks for nothing while it may fix itself', async () => {
    await show({ problem: SLOW }, [store(1, SLOW)]);
    expect(notice()).toHaveTextContent(/We couldn't load this page\. We'll try again on .+ Nothing for you to do\./);
    expect(buttons(notice())).toEqual(['Try now']);
  });
});

describe('an item with several stores', () => {
  it('one fails: said at that store only', async () => {
    await show({ status: 'active', problem: null, stores_needing_you: 1 }, [store(1, null), store(2, GONE)]);
    expect(screen.queryByRole('region', { name: "Why this item can't be checked" })).toBeNull();
    const row = screen.getByText(/This page is gone from the store/).closest('tr')!;
    expect(row.previousElementSibling).toHaveTextContent('shop2.example');
    expect(buttons(row)).toEqual(['Paste a new link', 'Try now', 'Remove this store']);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.deleteTrackerUrl).mockResolvedValue([store(1, null)]);
    fireEvent.click(within(row).getByRole('button', { name: 'Remove this store' }));
    await waitFor(() => expect(api.deleteTrackerUrl).toHaveBeenCalledWith(7, 2));
  });

  it('the one that counts may fix itself, but another asks for something: the top does not say "nothing to do"', async () => {
    await show({ problem: SLOW, stores_needing_you: 1 }, [store(1, SLOW), store(2, GONE, { condition: 'refurb' })]);
    expect(notice()).toHaveTextContent(/next to each store/);
    expect(notice()).not.toHaveTextContent(/Nothing for you to do/);
  });

  it('only stores that do not count work: said so, not "none"', async () => {
    await show({ problem: GONE, stores_needing_you: 1 }, [store(1, GONE), store(2, null, { condition: 'refurb' })]);
    expect(notice()).toHaveTextContent(/The stores this item's price comes from can't be read/);
  });

  it('"Try now" says how it went at each store', async () => {
    await show({ problem: GONE, stores_needing_you: 2 }, [store(1, GONE), store(2, GONE), store(3, GONE, { fetch_via: 'browser_box' })]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'read', 2: 'failed', 3: 'asked' }));
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, status: 'active', problem: null, stores_needing_you: 2 });
    vi.mocked(api.getTrackerUrls).mockResolvedValue([store(1, null), store(2, GONE), store(3, GONE, { fetch_via: 'browser_box' })]);
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    expect(await screen.findByText('We tried just now, and it worked.')).toBeInTheDocument();
    expect(screen.getByText("We tried just now, and it still didn't work.")).toBeInTheDocument();
    expect(screen.getByText(/We've asked for a check/)).toBeInTheDocument();
    expect(screen.getByRole('status', { name: 'Last check' })).toHaveTextContent('How it went is next to each store, below.');
  });

  it.each<[string, StoreChecks, string]>([
    ['both had to wait', { 1: 'put_off', 2: 'put_off' }, 'How it went is next to each store, below.'],
    ['both were only asked for', { 1: 'asked', 2: 'asked' }, 'How it went is next to each store, below.'],
    ['one failed', { 1: 'failed', 2: 'put_off' }, 'We tried just now. How it went is next to each store, below.'],
    ['one was read', { 1: 'read', 2: 'put_off' }, 'We tried just now. How it went is next to each store, below.'],
    ['not known for either', {}, ''],
  ])('the top says "tried" only if a store was: %s', async (_, checks, words) => {
    await show({ problem: GONE, stores_needing_you: 2 }, [store(1, GONE), store(2, GONE)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran(checks));
    const top = within(notice());
    fireEvent.click(top.getByRole('button', { name: 'Try now' }));
    expect(top.getByRole('button', { name: 'Trying...' })).toBeDisabled();
    await waitFor(() => expect(top.getByRole('button', { name: 'Try now' })).toBeEnabled());
    expect(top.getByRole('status').textContent).toBe(words);
    // Two rows, and each says only what is known of it.
    const said = Object.values(checks);
    expect(screen.queryAllByText(/asked us to slow down/)).toHaveLength(said.filter(c => c === 'put_off').length);
    expect(screen.queryAllByText(/We've asked for a check/)).toHaveLength(said.filter(c => c === 'asked').length);
  });

  it('does not say it worked when one store was not read', async () => {
    await show({ problem: GONE, stores_needing_you: 1 }, [store(1, GONE), store(2, null)]);
    vi.mocked(api.checkTracker).mockResolvedValue(ran({ 1: 'read', 2: 'put_off' }));
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, status: 'active', problem: null, stores_needing_you: 0 });
    vi.mocked(api.getTrackerUrls).mockResolvedValue([store(1, null), store(2, null)]);
    fireEvent.click(within(notice()).getByRole('button', { name: 'Try now' }));
    const result = screen.getByRole('status', { name: 'Last check' });
    await waitFor(() => expect(result).toHaveTextContent('We tried just now. How it went is next to each store, below.'));
    expect(result).not.toHaveTextContent('it worked');
  });

  it('all fail: the top says so, and each store says why', async () => {
    await show({ problem: GONE, stores_needing_you: 1 }, [store(1, SLOW), store(2, GONE)]);
    expect(notice()).toHaveTextContent(/None of this item's stores can be read right now\..*next to each store/);
    expect(screen.getByText(/We couldn't load this page/)).toBeInTheDocument();
    expect(screen.getByText(/This page is gone from the store/)).toBeInTheDocument();
  });
});
