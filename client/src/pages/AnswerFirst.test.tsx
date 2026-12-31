import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import * as api from '../api';
import type { Tracker, TrackerPriceStats, TrackerUrl } from '../types';
import TrackerDetail from './TrackerDetail';

// The item page: the price and the advice first, rarely used tools last and
// closed. Made-up data only.
vi.mock('../api');
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1, email: 'dana@household.example' } }) }));
vi.mock('../components/PriceChart', () => ({ default: () => <div>the chart</div> }));

const KETTLE = {
  id: 7, name: 'Made-up kettle', url: 'https://shop.example/kettle', normalized_url: null, threshold_price: 50,
  check_interval_minutes: 360, css_selector: null, last_price: 40, last_checked_at: '2026-01-02 14:00:00', last_error: null,
  consecutive_failures: 0, status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00', low_alert_mode: 'all',
  ai_verdict_tier: 'BUY', ai_verdict_reason_key: 'below_usual', ai_verdict_reason: '31% below its usual $58.00.',
} as unknown as Tracker;
const win = { min: 40, median: 58, max: 60, points: 30 };
const STATS: TrackerPriceStats = {
  span_days: 120, windows: { w30: win, w90: win, w365: win, all: win }, suggested_threshold: null,
  threshold_staleness: null, days_compared_90d: { days: 90, higher: 80, same: 10, lower: 0 }, low_alert_mode: 'all',
};
const seller = (id: number, url: string) => ({
  id, tracker_id: 7, url, position: id - 1, last_price: 40, last_checked_at: null, last_error: null, consecutive_failures: 0,
  status: 'active', condition: 'new', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
}) as TrackerUrl;
const HOUR = 3600000;
const window = (from: number, to: number) => ({
  doorbuster_start_at: new Date(Date.now() + from * HOUR).toISOString(),
  doorbuster_end_at: new Date(Date.now() + to * HOUR).toISOString(),
  doorbuster_interval_minutes: 3,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(api.getTracker).mockResolvedValue(KETTLE);
  vi.mocked(api.getPriceHistory).mockResolvedValue([]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({ 7: { sparkline: [], min_price: 40, min_price_at: '2026-01-02 14:00:00' } });
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.getTrackerUrls).mockResolvedValue([seller(1, KETTLE.url)]);
  vi.mocked(api.getOverlap).mockResolvedValue(null as never);
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 });
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null);
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue(STATS);
});
afterEach(() => { vi.restoreAllMocks(); });

async function show(tracker: Partial<Tracker> = {}) {
  vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, ...tracker });
  render(
    <MemoryRouter initialEntries={['/tracker/7']}>
      <Routes>
        <Route path="/tracker/:id" element={<TrackerDetail />} />
        <Route path="/" element={<div>the dashboard</div>} />
      </Routes>
    </MemoryRouter>,
  );
  await screen.findByRole('heading', { name: 'Made-up kettle' });
}
const tools = () => document.getElementById('more-tools') as HTMLDetailsElement;

describe('alerts not set up', () => {
  beforeEach(() => {
    vi.mocked(api.getSettings).mockResolvedValue({});
    vi.mocked(api.listWebPushDevices).mockResolvedValue([]);
    vi.mocked(api.getAlertChoices).mockResolvedValue({ email: true, push: false, email_from: null });
    vi.mocked(api.updateSettings).mockResolvedValue({});
  });
  const off = () => screen.queryByText(/Alerts are off\./);

  it('asks once above the price; "Not now" leaves one plain line', async () => {
    await show();
    const question = await screen.findByRole('heading', { name: 'Want to hear when the price drops?' });
    expect(question.compareDocumentPosition(screen.getByText('Good price')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(off()).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(off()).toBeInTheDocument());
    expect(question).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Turn on' })).toHaveAttribute('href', '/settings');
  });

  it('with alerts of any kind, neither', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ ntfy_url: 'https://ntfy.example/x' });
    await show();
    await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Want to hear when the price drops?' })).toBeNull();
    expect(off()).toBeNull();
  });
});

describe('the picture', () => {
  it('comes before the name', async () => {
    await show({ picture_id: 'a'.repeat(32) });
    const picture = screen.getByTestId('product-picture');
    expect(picture.querySelector('img')).toHaveAttribute('src', `/api/pictures/${'a'.repeat(32)}`);
    expect(picture.compareDocumentPosition(screen.getByRole('heading', { name: 'Made-up kettle' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('makes room for the name field on a phone while editing', async () => {
    await show({ picture_id: 'a'.repeat(32) });
    const room = () => screen.getByTestId('product-picture').parentElement!;
    expect(room()).not.toHaveClass('hidden');
    fireEvent.click(screen.getByRole('button', { name: /^edit/i }));
    expect(screen.getByLabelText('Name')).toBeInTheDocument();
    expect(room()).toHaveClass('hidden', 'sm:block');
  });

  it('an item without one has the tile', async () => {
    await show({ picture_id: null });
    expect(screen.getByTestId('product-picture').querySelector('svg')).toBeInTheDocument();
  });
});

describe('the order of the page', () => {
  it('price and advice, chart, stores, alerts and target, then More tools, closed', async () => {
    await show();
    const parts = [
      screen.getByText('Good price'),
      await screen.findByText('the chart'),
      screen.getByRole('heading', { name: 'Stores' }),
      screen.getByRole('heading', { name: 'Alerts and target' }),
      tools(),
    ];
    for (let i = 1; i < parts.length; i++) {
      expect(parts[i - 1].compareDocumentPosition(parts[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    expect(tools().open).toBe(false);
    for (const name of ['Pause', 'CSV', 'JSON', 'Save Doorbuster']) {
      expect(within(tools()).getByRole('button', { name, hidden: true })).toBeInTheDocument();
    }
    // Delete is at the top, not here too.
    expect(tools()).not.toHaveTextContent(/delete/i);
  });

  it('a paused item offers Resume without opening More tools', async () => {
    await show({ status: 'paused' });
    vi.mocked(api.updateTracker).mockResolvedValue(KETTLE);
    const resume = screen.getAllByRole('button', { name: 'Resume', hidden: true }).find(b => !tools().contains(b));
    fireEvent.click(resume!);
    await waitFor(() => expect(api.updateTracker).toHaveBeenCalledWith(7, { status: 'active' }));
  });
});

describe('the store the price is from', () => {
  it('"Go to store" leads to the one with the price shown, and names it when there are several', async () => {
    const other = { ...seller(2, 'https://store.example/kettle'), last_price: 40 };
    vi.mocked(api.getTrackerUrls).mockResolvedValue([{ ...seller(1, KETTLE.url), last_price: 55 }, other]);
    await show();
    expect(screen.getByRole('link', { name: 'Go to store' })).toHaveAttribute('href', other.url);
    expect(screen.getByText('at store.example')).toBeInTheDocument();
  });

  it('with no price yet, it leads to the tracked link', async () => {
    vi.mocked(api.getTrackerUrls).mockResolvedValue([{ ...seller(1, KETTLE.url), last_price: null }]);
    await show({ last_price: null });
    expect(screen.getByRole('link', { name: 'Go to store' })).toHaveAttribute('href', KETTLE.url);
    expect(screen.getByText('No price yet')).toBeInTheDocument();
  });
});

describe('what is switched on shows outside the closed part', () => {
  const chip = (name: RegExp) => screen.queryAllByRole('button', { name }).filter(b => !tools().contains(b));

  it.each([
    ['on now', window(-1, 2), /doorbuster on until/i],
    ['set for later', window(1, 2), /doorbuster starts/i],
  ])('Doorbuster %s, and pressing it opens the tools', async (_label, times, text) => {
    await show(times);
    expect(chip(text)).toHaveLength(1);
    // Scrolled to once open: closed, it is too short to reach the top.
    let openWhenScrolled = false;
    tools().scrollIntoView = () => { openWhenScrolled = tools().open; };
    fireEvent.click(chip(text)[0]);
    expect(tools().open).toBe(true);
    expect(openWhenScrolled).toBe(true);
    expect(tools().querySelector('summary')).toHaveFocus();
  });

  it('an ended Doorbuster, or none, shows nothing there', async () => {
    await show(window(-3, -2));
    expect(chip(/^doorbuster/i)).toHaveLength(0);
    expect(within(tools()).getByText(/The last one ended/)).toBeInTheDocument();
  });

  it('buying help', async () => {
    await show({ buy_armed: 1 });
    expect(chip(/buying help is on/i)).toHaveLength(1);
  });
});

describe('buying help', () => {
  const arm = () => screen.queryByText('Buying help');

  it('is hidden when no store is Amazon', async () => {
    await show();
    expect(arm()).toBeNull();
  });

  it('shows when any store is, not only the first', async () => {
    vi.mocked(api.getTrackerUrls).mockResolvedValue([seller(1, KETTLE.url), seller(2, 'https://www.amazon.com/dp/B0MADEUP01')]);
    await show();
    expect(arm()).toBeInTheDocument();
    expect(tools()).toHaveTextContent('takes you to Amazon to buy it yourself, then asks what you paid. Only a New price at amazon.com does this.');
  });

  it.each(['https://www.amazon.de/dp/B0MADEUP01', 'https://notamazon.com/dp/B0MADEUP01', 'https://amazon.com.shop.example/dp/B0MADEUP01'])(
    'is hidden for %s, which can never become a purchase link', async url => {
      vi.mocked(api.getTrackerUrls).mockResolvedValue([seller(1, url)]);
      await show();
      expect(arm()).toBeNull();
    });

  it('stays for an item that has it on, so it can be turned off', async () => {
    await show({ buy_armed: 1 });
    vi.mocked(api.setTrackerArm).mockResolvedValue(KETTLE as never);
    fireEvent.click(screen.getByRole('button', { name: 'Stop buying help', hidden: true }));
    await waitFor(() => expect(api.setTrackerArm).toHaveBeenCalledWith(7, false, 1));
  });
});

describe('the chart ranges', () => {
  it('1 year and All: a year is asked for by days, All sends no range', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: '1 year' }));
    await waitFor(() => expect(api.getPriceHistory).toHaveBeenLastCalledWith(7, '365d'));
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    await waitFor(() => expect(api.getPriceHistory).toHaveBeenLastCalledWith(7, undefined));
    expect(screen.getByRole('button', { name: 'All' })).toHaveAttribute('aria-pressed', 'true');
  });

  const reading = (price: number) => [{ id: 1, tracker_id: 7, price, currency: 'USD', scraped_at: '2026-01-02 14:00:00', seller_url: null }] as never;

  it('a slow answer for a range left behind never replaces the newer one', async () => {
    vi.mocked(api.getPriceHistory).mockResolvedValueOnce(reading(38.5));
    await show();
    await screen.findByText('$38.50');
    let answerLate: (rows: never) => void = () => {};
    vi.mocked(api.getPriceHistory).mockReturnValueOnce(new Promise(r => { answerLate = r; }));
    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    // Meanwhile the old prices are dimmed.
    expect(screen.getByText('Latest prices, one by one').closest('details')).toHaveClass('opacity-40');
    vi.mocked(api.getPriceHistory).mockResolvedValueOnce(reading(41.23));
    fireEvent.click(screen.getByRole('button', { name: '90d' }));
    await screen.findByText('$41.23');
    answerLate(reading(99.87));
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByText('$41.23')).toBeInTheDocument();
    expect(screen.queryByText('$99.87')).toBeNull();
  });

  it("when a range can't be read, the prices of the last one go too", async () => {
    vi.mocked(api.getPriceHistory).mockResolvedValueOnce(reading(41.23));
    await show();
    await screen.findByText('$41.23');
    vi.mocked(api.getPriceHistory).mockRejectedValueOnce(new Error('The server had a problem.'));
    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    await screen.findByText(/Couldn't load the price history/);
    expect(screen.queryByText('$41.23')).toBeNull();
    expect(console.error).toHaveBeenCalledWith('tracker detail: chart load failed', { trackerId: 7, range: '7d', error: 'The server had a problem.' });
  });

  it('changing the range reads only the chart, and keeps what was typed elsewhere', async () => {
    await show();
    const target = screen.getByLabelText('Target price, or less');
    fireEvent.change(target, { target: { value: '44' } });
    const interval = screen.getByLabelText(/check every \(minutes\)/i);
    fireEvent.change(interval, { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: '90d' }));
    await waitFor(() => expect(api.getPriceHistory).toHaveBeenCalledTimes(2));
    expect(api.getTracker).toHaveBeenCalledTimes(1);
    expect(target).toHaveValue(44);
    expect(interval).toHaveValue(5);
  });
});

describe('the lowest price ever', () => {
  it("shows on an item's first day", async () => {
    vi.mocked(api.getTrackerPriceStats).mockResolvedValue({ ...STATS, span_days: 0 });
    await show();
    expect(await screen.findByText(/Lowest so far/)).toHaveTextContent('Lowest so far: $40.00');
  });

  it("shows when the statistics can't be read", async () => {
    vi.mocked(api.getTrackerPriceStats).mockRejectedValue(new Error('The server had a problem.'));
    await show();
    expect(await screen.findByText(/Couldn't load the lowest and usual prices/)).toBeInTheDocument();
    expect(screen.getByText(/Lowest so far/)).toHaveTextContent('Lowest so far: $40.00');
    expect(console.error).toHaveBeenCalledWith('price stats: load failed', { trackerId: 7, error: 'The server had a problem.' });
  });
});

describe('past alerts', () => {
  it('say why and how each was sent, and savings only under the target', async () => {
    const base = { tracker_id: 7, tracker_url_id: 1, tracker_name: 'Made-up kettle', tracker_url: KETTLE.url, seller_url: KETTLE.url, sent_at: '2026-01-02 14:00:00' };
    vi.mocked(api.getNotificationHistory).mockResolvedValue([
      { ...base, id: 1, price: 79, threshold_price: 50, alert_type: 'low_90d', channel: 'web_push' },
      { ...base, id: 2, price: 45.5, threshold_price: 50, alert_type: 'threshold', channel: 'email' },
    ]);
    await show();
    const list = screen.getByRole('heading', { name: 'Past alerts' }).parentElement!;
    const [low, target] = within(list).getAllByRole('listitem');
    expect(within(low).getByText('Lowest price in 90 days')).toBeInTheDocument();
    expect(within(low).getByText('Browser notification')).toBeInTheDocument();
    expect(within(low).queryByText('Savings')).toBeNull();
    expect(list).not.toHaveTextContent('-$');
    expect(within(target).getByText('At or below your target')).toBeInTheDocument();
    expect(within(target).getByText('$4.50')).toBeInTheDocument();
    // On its own page the item isn't named again.
    expect(within(list).queryByText('Made-up kettle')).toBeNull();
  });
});

it('where the alert rules stand is read again after a check and when a store is removed, at the same price', async () => {
  const at = (below_usual_state: 'crossed' | 'told') => ({ ...STATS, alert_rules: {
    smallest_drop: { amount: 0.25, pct: 1 }, usual_price: 58, below_usual_pct: 15, below_usual_at: 49.3, below_usual_state, sold_out: null,
  } });
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue(at('crossed'));
  vi.mocked(api.getTrackerUrls).mockResolvedValue([seller(1, KETTLE.url), seller(2, 'https://other.example/kettle')]);
  vi.mocked(api.checkTracker).mockResolvedValue({ store_checks: { 1: 'read' } } as never);
  await show({ below_usual_pct: 15 });
  expect(await screen.findByText(/no alert has gone out yet/)).toBeInTheDocument();
  vi.mocked(api.getTrackerPriceStats).mockResolvedValue(at('told'));
  fireEvent.click(screen.getByRole('button', { name: 'Check now' }));
  expect(await screen.findByText(/has to go back above \$49\.30/)).toBeInTheDocument();
  expect(screen.queryByText(/no alert has gone out yet/)).toBeNull();

  vi.mocked(api.getTrackerPriceStats).mockResolvedValue(at('crossed'));
  vi.mocked(api.deleteTrackerUrl).mockResolvedValue([seller(1, KETTLE.url)]);
  vi.spyOn(globalThis, 'confirm').mockReturnValue(true);
  fireEvent.click(screen.getAllByTitle('Remove store')[1]);
  expect(await screen.findByText(/no alert has gone out yet/)).toBeInTheDocument();
});

describe('the target', () => {
  it.each(['0', '-5'])('%s is not one that can be sent', async value => {
    await show();
    const target = screen.getByLabelText('Target price, or less') as HTMLInputElement;
    fireEvent.change(target, { target: { value } });
    expect(target.checkValidity()).toBe(false);
    fireEvent.click(screen.getByRole('button', { name: 'Save target' }));
    expect(api.updateTracker).not.toHaveBeenCalled();
  });

  it('is set, and cleared, where the alerts are', async () => {
    await show();
    vi.mocked(api.updateTracker).mockImplementation(async (_id, change) => ({ ...KETTLE, ...change }) as Tracker);
    const target = screen.getByLabelText('Target price, or less');
    const save = screen.getByRole('button', { name: 'Save target' });
    expect(target).toHaveValue(50);
    expect(save).toBeDisabled();
    fireEvent.change(target, { target: { value: '45' } });
    fireEvent.click(save);
    expect(await screen.findByText('$45.00')).toBeInTheDocument();
    expect(api.updateTracker).toHaveBeenLastCalledWith(7, { threshold_price: 45 });
    fireEvent.change(target, { target: { value: '' } });
    fireEvent.click(save);
    await waitFor(() => expect(api.updateTracker).toHaveBeenLastCalledWith(7, { threshold_price: null }));
    await waitFor(() => expect(screen.queryByText(/target now/i)).toBeNull());
  });

  it('a target that was refused stays typed, with the reason', async () => {
    await show();
    vi.mocked(api.updateTracker).mockRejectedValueOnce(new Error('The target price must be more than 0.'));
    const target = screen.getByLabelText('Target price, or less');
    fireEvent.change(target, { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save target' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save. The target price must be more than 0.");
    expect(target).toHaveValue(12);
  });

  it('editing the name leaves the target alone', async () => {
    await show();
    vi.mocked(api.updateTracker).mockResolvedValue(KETTLE);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Made-up pot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(api.updateTracker).toHaveBeenCalledWith(7, { name: 'Made-up pot', check_interval_minutes: 360 }));
  });
});

describe('Delete', () => {
  const button = () => screen.getByRole('button', { name: 'Delete' });
  const press = (answer: boolean) => {
    const ask = vi.spyOn(globalThis, 'confirm').mockReturnValue(answer);
    fireEvent.click(button());
    return ask;
  };

  it('is last in the row of "I bought this", and asks first: "Cancel" sends nothing', async () => {
    await show();
    const row = screen.getByRole('button', { name: 'I bought this' }).parentElement!;
    expect(row.lastElementChild).toBe(button());
    const question = press(false).mock.calls[0][0]!;
    for (const words of ['Delete "Made-up kettle"?', "can't be undone", 'price history', 'recorded as bought', 'pause it instead']) {
      expect(question).toContain(words);
    }
    expect(api.deleteTracker).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Made-up kettle' })).toBeInTheDocument();
  });

  it('sends one request, then goes to the dashboard', async () => {
    await show();
    vi.mocked(api.deleteTracker).mockResolvedValue(undefined);
    press(true);
    expect(button()).toBeDisabled();
    fireEvent.click(button());
    expect(await screen.findByText('the dashboard')).toBeInTheDocument();
    expect(vi.mocked(api.deleteTracker).mock.calls).toEqual([[7]]);
  });

  it('one already deleted in another tab goes to the dashboard too', async () => {
    await show();
    vi.mocked(api.deleteTracker).mockRejectedValue(Object.assign(new Error('gone'), { status: 404 }));
    press(true);
    expect(await screen.findByText('the dashboard')).toBeInTheDocument();
  });

  it('a failure is said and logged, and the page stays', async () => {
    await show();
    vi.mocked(api.deleteTracker).mockRejectedValue(new Error('made-up failure'));
    press(true);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't delete this item. Try again.");
    expect(console.error).toHaveBeenCalledWith('tracker detail: delete failed', { trackerId: 7, error: 'made-up failure' });
    expect(screen.getByRole('heading', { name: 'Made-up kettle' })).toBeInTheDocument();
    expect(button()).toBeEnabled();
  });
});
