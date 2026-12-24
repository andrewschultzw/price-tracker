import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import * as api from '../api';
import type { LinkCheck, StoreProblem, Tracker, TrackerPriceStats, TrackerUrl } from '../types';
import TrackerDetail from './TrackerDetail';

// Changing a store's link from the item page. Made-up data only.
vi.mock('../api');
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, email: 'dana@household.example' } }) }));
vi.mock('../components/PriceChart', () => ({ default: () => <div>the chart</div> }));

const LAMP = {
  id: 7, name: 'Made-up lamp', url: 'https://shop.example/lamp', normalized_url: null, threshold_price: 95,
  check_interval_minutes: 360, css_selector: null, last_price: 100, last_checked_at: '2026-01-02 14:00:00', last_error: null,
  consecutive_failures: 0, status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00', low_alert_mode: 'all',
} as unknown as Tracker;
const GONE: StoreProblem = { kind: 'listing_gone', needs_you: true, retries: true, next_check_at: null };
const store = (id: number, url: string, more: Partial<TrackerUrl> = {}) => ({
  id, tracker_id: 7, url, position: id - 1, last_price: 100, last_checked_at: '2026-01-02 14:00:00', last_error: null,
  consecutive_failures: 0, status: 'active', problem: null, condition: 'new',
  created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00', ...more,
}) as TrackerUrl;
const OLD = store(1, 'https://shop.example/lamp');
const NEW = store(2, 'https://other.example/lamp-2', { last_price: 90 });
const READ: LinkCheck = {
  reading: { name: 'Lamp, second edition', price: 90, currency: 'USD', url: 'https://other.example/lamp-2?from=short' },
  was_here: false, goes_back: false, at_target: false, counts: true, turns_on: false,
};
const LINK = { url: 'https://other.example/lamp-2', condition: 'new' as const };

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(api.getPriceHistory).mockResolvedValue([]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({});
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.getOverlap).mockResolvedValue(null as never);
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 });
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null);
  const win = { min: 90, median: 100, max: 100, points: 30 };
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue({
    span_days: 1, windows: { w30: win, w90: win, w365: win, all: win }, suggested_threshold: null,
    threshold_staleness: null, days_compared_90d: null, low_alert_mode: 'all',
  } as TrackerPriceStats);
  vi.mocked(api.checkNewLink).mockResolvedValue(READ);
});
afterEach(() => { vi.restoreAllMocks(); });

const Where = () => { const l = useLocation(); return <div>went to {l.pathname + l.search}</div>; };

async function open(stores: TrackerUrl[] = [OLD], item: Partial<Tracker> = {}) {
  vi.mocked(api.getTracker).mockResolvedValue({ ...LAMP, ...item });
  vi.mocked(api.getTrackerUrls).mockResolvedValue(stores);
  render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Routes>
        <Route path="/tracker/:id" element={<TrackerDetail />} />
        <Route path="/add" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Made-up lamp' });
  fireEvent.click(screen.getByRole('button', { name: 'Change the link to shop.example' }));
}
const dialog = () => within(screen.getByRole('dialog', { name: 'Change the link' }));
const press = (name: string) => fireEvent.click(dialog().getByRole('button', { name }));
async function look(url = LINK.url) {
  fireEvent.change(dialog().getByLabelText('New link'), { target: { value: url } });
  press('Check this link');
  await dialog().findByText(/Is this the same product/);
}

describe('changing the link of a store', () => {
  it('shows both pages and asks, with nothing chosen, before anything changes', async () => {
    await open();
    await look();
    expect(api.checkNewLink).toHaveBeenCalledWith(7, 1, LINK);
    expect(dialog().getByRole('region', { name: 'Now' })).toHaveTextContent('Made-up lamp$100.00shop.example');
    expect(dialog().getByRole('region', { name: 'New link' })).toHaveTextContent('Lamp, second edition$90.00other.example');
    expect(dialog().getByText('Is this the same product, in the same size and version?')).toBeInTheDocument();
    expect(api.changeLink).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/target\. You won't|was on this item|only counts/);
    expect(dialog().getByText('The price history carries on with the new link.')).toBeInTheDocument();
  });

  it('yes: changes it, says so, and offers to change it back', async () => {
    await open();
    await look();
    const now = [{ ...NEW, position: 0 }];
    vi.mocked(api.changeLink).mockResolvedValue({ changed: true, added: false, stores: now });
    vi.mocked(api.getTrackerUrls).mockResolvedValue(now);
    vi.mocked(api.getTrackerPublicSlug).mockResolvedValue('lamp-second-edition');
    press('Yes, change the link');
    const said = (await screen.findByText(/The link was changed/)).closest('[role=status]') as HTMLElement;
    expect(api.changeLink).toHaveBeenCalledWith(7, 1, LINK, READ.reading);
    // The old address is only text: opening it wouldn't change anything back.
    expect(within(said).queryByRole('link')).toBeNull();
    expect(said).toHaveTextContent(OLD.url);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.getByRole('button', { name: 'Change the link to other.example' })).toBeInTheDocument();
    // The public page is the new link's.
    expect(await screen.findByRole('link', { name: /View public page/ })).toHaveAttribute('href', '/p/lamp-second-edition');
  });

  describe('"Change it back"', () => {
    async function changed(old: Partial<TrackerUrl> = {}) {
      await open([{ ...OLD, ...old }]);
      await look();
      vi.mocked(api.changeLink).mockResolvedValue({ changed: true, added: false, stores: [{ ...NEW, position: 0 }] });
      vi.mocked(api.getTrackerUrls).mockResolvedValue([{ ...NEW, position: 0 }]);
      press('Yes, change the link');
      await screen.findByText(/The link was changed/);
      vi.mocked(api.checkNewLink).mockClear();
    }
    const goBack = () => fireEvent.click(screen.getByRole('button', { name: 'Change it back' }));

    it('checks the old link at once, under its old label, and asks as usual', async () => {
      vi.mocked(api.checkNewLink).mockResolvedValue({ ...READ, reading: { ...READ.reading!, name: 'Lamp', url: OLD.url }, was_here: true, goes_back: true });
      await changed({ condition: 'open_box' });
      goBack();
      expect(await dialog().findByText(/Is this the same product/)).toBeInTheDocument();
      expect(api.checkNewLink).toHaveBeenCalledTimes(1);
      expect(api.checkNewLink).toHaveBeenCalledWith(7, 2, { url: OLD.url, condition: 'open_box' });
      expect(dialog().getByText(/its price history goes back to it\. Prices read since then stop counting/)).toBeInTheDocument();
      expect(dialog().queryByText(/carries on/)).toBeNull();
      press('Yes, change the link');
      await waitFor(() => expect(api.changeLink).toHaveBeenLastCalledWith(7, 2, { url: OLD.url, condition: 'open_box' }, expect.anything()));
    });

    it('to a store we cannot read right away: it takes its place again, with nothing to compare', async () => {
      vi.mocked(api.checkNewLink).mockResolvedValue({ ...READ, reading: null, was_here: true, goes_back: true });
      await changed();
      goBack();
      expect(await dialog().findByText(/It takes its place again now, and its price follows with its next check/)).toBeInTheDocument();
      expect(dialog().queryByText(/added next to/)).toBeNull();
      expect(dialog().getByRole('button', { name: 'Yes, change the link' })).toBeInTheDocument();
    });

    it('once that store is removed there is nothing to change back', async () => {
      await changed();
      vi.mocked(api.getTrackerUrls).mockResolvedValue([store(3, 'https://third.example/lamp')]);
      vi.mocked(api.checkTracker).mockResolvedValue({ ...LAMP } as never);
      fireEvent.click(screen.getByRole('button', { name: /Check now/i }));
      await waitFor(() => expect(screen.queryByText(/Was that a mistake/)).toBeNull());
      expect(screen.queryByRole('button', { name: 'Change it back' })).toBeNull();
      expect(document.body.textContent).not.toContain(OLD.url);
    });

    it('the old page is gone: says it stays as it is, and why', async () => {
      await changed({ condition: 'open_box' });
      vi.mocked(api.checkNewLink).mockRejectedValue(new Error("This listing looks removed, or the page wasn't found."));
      goBack();
      expect(await dialog().findByRole('alert')).toHaveTextContent("We couldn't change it back, so the link stays as it is now. This listing looks removed");
      expect(dialog().getByLabelText('New link')).toHaveValue(OLD.url);
      expect(dialog().getByLabelText('Condition')).toHaveValue('open_box');
      // The link icon afterwards starts empty again.
      press('Cancel');
      fireEvent.click(screen.getByRole('button', { name: 'Change the link to other.example' }));
      expect(dialog().getByLabelText('New link')).toHaveValue('');
      expect(api.checkNewLink).toHaveBeenCalledTimes(1);
    });
  });

  it('no: changes nothing, and offers a new item for the other product', async () => {
    await open();
    await look();
    press("No, it's different");
    expect(dialog().getByText(/this item stays as it is/)).toBeInTheDocument();
    fireEvent.click(dialog().getByRole('link', { name: 'Track it as a new item' }));
    expect(await screen.findByText(/^went to/)).toHaveTextContent('went to /add?url=https%3A%2F%2Fother.example%2Flamp-2&name=Lamp%2C+second+edition');
    expect(api.changeLink).not.toHaveBeenCalled();
  });

  it('the page changed since: shows it and asks again', async () => {
    await open();
    await look();
    const now = { ...READ, reading: { ...READ.reading!, price: 93 } };
    vi.mocked(api.changeLink).mockResolvedValueOnce({ changed: false, check: now });
    press('Yes, change the link');
    expect(await dialog().findByRole('alert')).toHaveTextContent('The page has changed since you looked');
    expect(dialog().getByRole('region', { name: 'New link' })).toHaveTextContent('$93.00');
    vi.mocked(api.changeLink).mockResolvedValueOnce({ changed: true, added: false, stores: [NEW] });
    press('Yes, change the link');
    await waitFor(() => expect(api.changeLink).toHaveBeenLastCalledWith(7, 1, LINK, now.reading));
  });

  it('says what the owner should know first', async () => {
    vi.mocked(api.checkNewLink).mockResolvedValue({ ...READ, at_target: true, was_here: true, turns_on: true });
    await open();
    await look();
    expect(dialog().getByText(/This is already at or below your target\. You won't get an alert/)).toBeInTheDocument();
    expect(dialog().getByText(/This link was on this item before/)).toBeInTheDocument();
    expect(dialog().getByText(/refurbished, open-box and warehouse prices will count/)).toBeInTheDocument();
  });

  it('a page with no name, out of stock, whose label does not count: all said', async () => {
    vi.mocked(api.checkNewLink).mockResolvedValue({ ...READ, reading: { ...READ.reading!, name: null, price: null }, counts: false });
    await open();
    fireEvent.change(dialog().getByLabelText('Condition'), { target: { value: 'refurb' } });
    await look();
    expect(api.checkNewLink).toHaveBeenCalledWith(7, 1, { ...LINK, condition: 'refurb' });
    expect(dialog().getByRole('region', { name: 'New link' })).toHaveTextContent("We couldn't read this page's name.Out of stock, Refurbished");
    expect(dialog().getByText(/only counts new prices/)).toBeInTheDocument();
  });

  it('starts with the label of the old store', async () => {
    await open([{ ...OLD, condition: 'open_box' }]);
    expect(dialog().getByLabelText('Condition')).toHaveValue('open_box');
  });

  it('a link that cannot be read: says why and stays, with the link still there', async () => {
    vi.mocked(api.checkNewLink).mockRejectedValue(new Error("Couldn't find a price on this page."));
    await open();
    fireEvent.change(dialog().getByLabelText('New link'), { target: { value: LINK.url } });
    press('Check this link');
    expect(await dialog().findByRole('alert')).toHaveTextContent("Couldn't find a price on this page.");
    expect(dialog().getByLabelText('New link')).toHaveValue(LINK.url);
    expect(dialog().queryByRole('link', { name: 'Track it as a new item' })).toBeNull();
  });

  it('another currency: offers a new item', async () => {
    vi.mocked(api.checkNewLink).mockRejectedValue(Object.assign(new Error("This store's prices are in another currency."), { status: 409, code: 'other_currency' }));
    await open();
    fireEvent.change(dialog().getByLabelText('New link'), { target: { value: LINK.url } });
    press('Check this link');
    expect(await dialog().findByRole('link', { name: 'Track it as a new item' })).toHaveAttribute('href', '/add?url=https%3A%2F%2Fother.example%2Flamp-2');
  });

  it('stays open while it is being changed, and closes on Escape otherwise', async () => {
    await open();
    await look();
    let fail!: (e: Error) => void;
    vi.mocked(api.changeLink).mockReturnValue(new Promise((_, r) => { fail = r; }));
    press('Yes, change the link');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(dialog().getByRole('button', { name: 'Changing...' })).toBeDisabled();
    fail(new Error('This store was removed.'));
    expect(await dialog().findByRole('alert')).toHaveTextContent('This store was removed.');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

it('the keyboard goes on at what was read, and at what went wrong', async () => {
  await open();
  expect(dialog().getByLabelText('New link')).toHaveFocus();
  fireEvent.change(dialog().getByLabelText('New link'), { target: { value: LINK.url } });
  vi.mocked(api.checkNewLink).mockRejectedValueOnce(new Error("Couldn't find a price on this page."));
  (document.activeElement as HTMLElement).blur();
  press('Check this link');
  await dialog().findByRole('alert');
  expect(dialog().getByLabelText('New link')).toHaveFocus();
  await look();
  expect(document.activeElement).toHaveTextContent(/^NowMade-up lamp.*Is this the same product/);
  (document.activeElement as HTMLElement).blur();
  vi.mocked(api.changeLink).mockRejectedValue(new Error('This store was removed.'));
  press('Yes, change the link');
  await dialog().findByRole('alert');
  expect(document.activeElement).toHaveTextContent(/Is this the same product/);
  press("No, it's different");
  expect(document.activeElement).toHaveTextContent(/^Then this item stays as it is/);
});

it('a change that finishes on another item is not shown there', async () => {
  let go!: (to: string) => void;
  const Nav = () => { const n = useNavigate(); go = n; return null; };
  const FAN = { ...LAMP, id: 8, name: 'Made-up fan', url: 'https://fan.example/fan' };
  const fan = store(9, 'https://fan.example/fan', { tracker_id: 8, position: 0 });
  vi.mocked(api.getTracker).mockImplementation(async id => (id === 8 ? FAN : LAMP));
  vi.mocked(api.getTrackerUrls).mockImplementation(async id => (id === 8 ? [fan] : [OLD]));
  render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Nav />
      <Routes><Route path="/tracker/:id" element={<TrackerDetail />} /></Routes>
    </MemoryRouter>,
  );
  fireEvent.click(await screen.findByRole('button', { name: 'Change the link to shop.example' }));
  await look();
  let finish!: (r: { changed: true; added: boolean; stores: TrackerUrl[] }) => void;
  vi.mocked(api.changeLink).mockReturnValue(new Promise(r => { finish = r; }));
  press('Yes, change the link');
  act(() => go('/tracker/8'));
  await screen.findByRole('button', { name: 'Change the link to fan.example' });
  await act(async () => { finish({ changed: true, added: false, stores: [NEW] }); });
  expect(screen.queryByText(/The link was changed/)).toBeNull();
  expect(screen.queryByRole('button', { name: 'Change the link to other.example' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Change the link to fan.example' })).toBeInTheDocument();
});

it('a store we cannot read right away: added next to the old one, whose row says so', async () => {
  vi.mocked(api.checkNewLink).mockResolvedValue({ ...READ, reading: null });
  await open();
  await look();
  expect(dialog().getByText(/the old one stays until you remove it/)).toBeInTheDocument();
  const both = [OLD, { ...NEW, last_price: null, last_checked_at: null, new_link_waiting: true }];
  vi.mocked(api.changeLink).mockResolvedValue({ changed: true, added: true, stores: both });
  vi.mocked(api.getTrackerUrls).mockResolvedValue(both);
  press('Yes, add the new link');
  expect(await screen.findByText(/The new link was added and is waiting/)).toBeInTheDocument();
  expect(api.changeLink).toHaveBeenCalledWith(7, 1, LINK, null);
  const row = screen.getByRole('button', { name: 'Change the link to other.example' }).closest('tr')!;
  expect(row).toHaveTextContent('Waiting');
  expect(row.nextElementSibling).toHaveTextContent('Waiting for its first check. The other link stays until you remove it.');
});

it('"Paste a new link" on a failing store changes that store', async () => {
  const failing = store(2, 'https://gone.example/lamp', { problem: GONE, status: 'dormant' });
  await open([OLD, failing], { stores_needing_you: 1 });
  press('Cancel');
  const row = screen.getByText(/This page is gone from the store/).closest('tr')!;
  fireEvent.click(within(row).getByRole('button', { name: 'Paste a new link' }));
  await look();
  expect(api.checkNewLink).toHaveBeenCalledWith(7, 2, LINK);
});
