import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactElement } from 'react';
import * as api from '../api';
import { SessionExpiredError } from '../lib/error-text';
import type { StoreChecks, InviteCode, Project, ProjectDetail, Tracker } from '../types';
import { AddTrackerModal } from '../components/AddTrackerModal';
import { AppKeysCard } from '../components/AppKeysCard';
import { ConnectedAppsCard } from '../components/ConnectedAppsCard';
import { DigestCard } from '../components/DigestCard';
import { InvitesCard } from '../components/InvitesCard';
import { PriceContext } from '../components/PriceContext.test-support';
import Admin from './Admin';
import Buy from './Buy';
import Category from './Category';
import CommunityDeals from './CommunityDeals';
import Dashboard from './Dashboard';
import Notifications from './Notifications';
import ProjectDetailPage from './ProjectDetail';
import Projects from './Projects';
import PublicProduct from './PublicProduct';
import Purchased from './Purchased';
import Savings from './Savings';
import Settings from './Settings';
import TrackerDetail from './TrackerDetail';
import Wishlist from './Wishlist';
import WishlistPublic from './WishlistPublic';

// A load that fails says so and offers "Try again"; it never looks like "there
// is nothing here". Made-up data only.
vi.mock('../api');
// The chart needs a layout jsdom hasn't got, and isn't what is tested.
vi.mock('../components/PriceChart', () => ({ default: () => null }));
// Settings holds the change-password card, which needs a signed-in user.
vi.mock('../components/PasswordCard', () => ({ PasswordCard: () => null }));

const DOWN = new Error('The server had a problem. Please try again in a moment.');
const KETTLE = {
  id: 7, name: 'Made-up kettle', url: 'https://shop.example/kettle', normalized_url: null, threshold_price: 50,
  check_interval_minutes: 360, css_selector: null, last_price: 40, last_checked_at: '2026-01-02 14:00:00', last_error: null,
  consecutive_failures: 0, status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00',
} as unknown as Tracker;
const PROJECT = {
  id: 3, user_id: 1, name: 'Made-up desk', target_total: 100, status: 'active', created_at: '2026-01-01 00:00:00', updated_at: '2026-01-01 00:00:00',
} as unknown as Project;
const DETAIL = { project: PROJECT, members: [], recent_notifications: [] } as unknown as ProjectDetail;

beforeEach(() => {
  vi.resetAllMocks();
  localStorage.clear();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.mocked(api.getTrackers).mockResolvedValue([KETTLE]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({});
  vi.mocked(api.getSettings).mockResolvedValue({ ntfy_url: 'https://ntfy.example/made-up', digest_channel: 'ntfy' });
  vi.mocked(api.getOverlapCounts).mockResolvedValue({});
  vi.mocked(api.listWebPushDevices).mockResolvedValue([]);
  vi.mocked(api.getNotificationHistory).mockResolvedValue([]);
  vi.mocked(api.markNotificationsRead).mockResolvedValue({ marked: 0 });
  vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 });
  vi.mocked(api.listProjects).mockResolvedValue([PROJECT]);
  vi.mocked(api.getProject).mockResolvedValue(DETAIL);
  vi.mocked(api.getTracker).mockResolvedValue(KETTLE);
  vi.mocked(api.getPriceHistory).mockResolvedValue([]);
  vi.mocked(api.getTrackerUrls).mockResolvedValue([]);
  vi.mocked(api.getOverlap).mockResolvedValue(null as never);
  vi.mocked(api.getTrackerPublicSlug).mockResolvedValue(null);
  vi.mocked(api.getTrackerPriceStats).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.getSavings).mockResolvedValue({ total_saved: 0, purchase_count: 0, since: null, monthly: [] });
  vi.mocked(api.getCommunityDeals).mockResolvedValue({ entries: [], generated_at: '2026-01-02T00:00:00Z' });
  vi.mocked(api.getMyInvites).mockResolvedValue([]);
  vi.mocked(api.getMyInviteQuota).mockResolvedValue({ used: 0, remaining: 3, default: 3 });
  vi.mocked(api.listApiTokens).mockResolvedValue([]);
  vi.mocked(api.listAppKeys).mockResolvedValue([]);
  vi.mocked(api.getWishlistShareToken).mockResolvedValue({ token: 't', share_url: 'https://app.example/wishlist/t' });
  vi.mocked(api.getMyWishlist).mockResolvedValue({ items: [], count: 0, guest_name: '' });
  vi.mocked(api.getPublicWishlist).mockResolvedValue({ display_name: null, items: [] });
  vi.mocked(api.getUsers).mockResolvedValue([]);
  vi.mocked(api.getInvites).mockResolvedValue([]);
  vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
  vi.mocked(api.listAdminFeedback).mockReturnValue(new Promise(() => {}));
  vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
});
afterEach(() => { vi.restoreAllMocks(); });

function show(element: ReactElement, path = '/x', at = '/x') {
  return render(
    <MemoryRouter initialEntries={[at]}>
      <Routes>
        <Route path={path} element={element} />
        <Route path="/" element={<div>the dashboard</div>} />
        <Route path="/projects" element={<div>the projects</div>} />
      </Routes>
    </MemoryRouter>,
  );
}
const tryAgain = () => fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

// [name, the call that fails, the element, its route and address, what an
// empty one says (never shown for a failure), what a good retry shows]
type Case = [string, () => { mockRejectedValueOnce: (e: unknown) => unknown }, ReactElement, string, string, RegExp | null, RegExp];
const CASES: Case[] = [
  ['Dashboard', () => vi.mocked(api.getTrackers), <Dashboard />, '/x', '/x', /no items yet|welcome to/i, /made-up kettle/i],
  ['a store page', () => vi.mocked(api.getTrackerStats), <Category />, '/s/:domain', '/s/shop.example', /no items from/i, /made-up kettle/i],
  ['Notifications', () => vi.mocked(api.getNotificationHistory), <Notifications />, '/x', '/x', /no notifications/i, /no notifications sent yet/i],
  ['Purchased', () => vi.mocked(api.listPurchases), <Purchased />, '/x', '/x', /no purchases/i, /no purchases yet/i],
  ['Projects', () => vi.mocked(api.listProjects), <Projects />, '/x', '/x', /no active projects/i, /made-up desk/i],
  ["Projects (one project's details)", () => vi.mocked(api.getProject), <Projects />, '/x', '/x', /no active projects/i, /made-up desk/i],
  ['a project', () => vi.mocked(api.getProject), <ProjectDetailPage />, '/p/:id', '/p/3', null, /made-up desk/i],
  ['an item', () => vi.mocked(api.getTracker), <TrackerDetail />, '/t/:id', '/t/7', /the dashboard/i, /made-up kettle/i],
  ["an item's purchases", () => vi.mocked(api.listPurchases), <TrackerDetail />, '/t/:id', '/t/7', /the dashboard/i, /made-up kettle/i],
  ['Savings', () => vi.mocked(api.getSavings), <Savings />, '/x', '/x', /no purchases/i, /no purchases yet/i],
  ['Deals', () => vi.mocked(api.getCommunityDeals), <CommunityDeals />, '/x', '/x', /no deals/i, /no deals yet/i],
  ['a shared wishlist', () => vi.mocked(api.getPublicWishlist), <WishlistPublic />, '/w/:token', '/w/t', /isn't valid/i, /wishlist/i],
  ['the weekly digest card', () => vi.mocked(api.getSettings), <DigestCard />, '/x', '/x', null, /send me a weekly digest/i],
  ['the invites card', () => vi.mocked(api.getMyInvites), <InvitesCard />, '/x', '/x', /no active invites/i, /no active invites/i],
  ['the connected apps card', () => vi.mocked(api.listApiTokens), <ConnectedAppsCard />, '/x', '/x', /no keys/i, /no keys yet/i],
  ['the app keys card', () => vi.mocked(api.listAppKeys), <AppKeysCard />, '/x', '/x', /no app keys/i, /no app keys yet/i],
  ['your wishlist', () => vi.mocked(api.getMyWishlist), <Wishlist />, '/x', '/x', /nothing here yet/i, /nothing here yet/i],
  ['the add-to-project list', () => vi.mocked(api.getTrackers),
    <AddTrackerModal projectId={3} excludeIds={new Set()} onClose={() => {}} onAdded={() => {}} />, '/x', '/x', /no items match/i, /made-up kettle/i],
  ['Admin invites', () => vi.mocked(api.getInvites), <Admin />, '/x', '/x?tab=invites', /no invite codes/i, /no invite codes yet/i],
];

describe('a failed load', () => {
  it.each(CASES)('%s: says so, never that it is empty, and Try again loads it', async (_name, call, element, path, at, empty, good) => {
    call().mockRejectedValueOnce(DOWN);
    show(element, path, at);
    expect(await screen.findByRole('alert')).toHaveTextContent(/^Couldn't load .*The server had a problem\./);
    if (empty) expect(screen.queryByText(empty)).toBeNull();
    tryAgain();
    expect((await screen.findAllByText(good)).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('a purchase link and a public product page say so too', async () => {
    vi.mocked(api.getBuyIntent).mockRejectedValue(DOWN);
    vi.mocked(api.getPublicProduct).mockRejectedValue(DOWN);
    const buy = show(<Buy />, '/buy/:token', '/buy/made-up');
    expect(await screen.findByText("Couldn't load this purchase.")).toBeInTheDocument();
    tryAgain();
    await waitFor(() => expect(api.getBuyIntent).toHaveBeenCalledTimes(2));
    buy.unmount();
    show(<PublicProduct />, '/p/:slug', '/p/made-up');
    expect(await screen.findByText("Couldn't load this product.")).toBeInTheDocument();
    tryAgain();
    await waitFor(() => expect(api.getPublicProduct).toHaveBeenCalledTimes(2));
  });

  it("an item's price context says so, and Try again loads it", async () => {
    vi.mocked(api.getTrackerPriceStats).mockRejectedValueOnce(DOWN);
    render(<PriceContext tracker={KETTLE} onTrackerUpdated={() => {}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the lowest and usual prices.");
    vi.mocked(api.getTrackerPriceStats).mockResolvedValueOnce({ span_days: 0 } as never);
    tryAgain();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it.each([
    ['Dashboard', () => vi.mocked(api.getTrackers), <Dashboard />, '/x', /no items yet|couldn't load/i],
    ['Projects', () => vi.mocked(api.listProjects), <Projects />, '/x', /no active projects|couldn't load/i],
    ['an item', () => vi.mocked(api.getTracker), <TrackerDetail />, '/t/:id', /couldn't load|isn't here/i],
  ] as Array<[string, Case[1], ReactElement, string, RegExp]>)('%s: with the session over, no error and no "empty" while it goes to sign in', async (_name, call, element, path, wrong) => {
    call().mockRejectedValueOnce(new SessionExpiredError());
    show(element, path, path.replace(':id', '7'));
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText(wrong)).toBeNull();
  });
});

describe('failures after a good load keep what is on the page', () => {
  it('Dashboard: the list stays, with a note that it may be out of date', async () => {
    vi.mocked(api.checkTracker).mockResolvedValue({ ...KETTLE, store_checks: {} });
    show(<Dashboard />);
    await screen.findByText('Made-up kettle');
    vi.mocked(api.getTrackers).mockRejectedValueOnce(DOWN);
    fireEvent.click(screen.getByTitle('Check now'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/may be out of date/);
    expect(screen.getByText('Made-up kettle')).toBeInTheDocument();
    tryAgain();
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
  });

  it('an item: when another chart range fails to load, only the chart says so', async () => {
    show(<TrackerDetail />, '/t/:id', '/t/7');
    await screen.findByRole('heading', { name: 'Made-up kettle' });
    vi.mocked(api.getPriceHistory).mockRejectedValueOnce(DOWN);
    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the price history.");
    expect(screen.getByRole('heading', { name: 'Made-up kettle' })).toBeInTheDocument();
  });

  it('an item: a slow failure for a range left behind says nothing over the newer one', async () => {
    show(<TrackerDetail />, '/t/:id', '/t/7');
    await screen.findByRole('heading', { name: 'Made-up kettle' });
    let failLate: (e: Error) => void = () => {};
    vi.mocked(api.getPriceHistory).mockReturnValueOnce(new Promise((_, reject) => { failLate = reject; }));
    fireEvent.click(screen.getByRole('button', { name: '7d' }));
    const at = '2026-01-02 14:00:00';
    vi.mocked(api.getPriceHistory).mockResolvedValueOnce([{ id: 1, tracker_id: 7, price: 41.23, currency: 'USD', scraped_at: at, seller_url: null }] as never);
    fireEvent.click(screen.getByRole('button', { name: '90d' }));
    await screen.findByText('$41.23');
    failLate(DOWN);
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('$41.23')).toBeInTheDocument();
  });

  it('an item: a check that finishes after the range changed reads the range now shown', async () => {
    let finish: (t: Tracker & { store_checks: StoreChecks }) => void = () => {};
    vi.mocked(api.checkTracker).mockReturnValueOnce(new Promise(r => { finish = r; }));
    show(<TrackerDetail />, '/t/:id', '/t/7');
    fireEvent.click(await screen.findByRole('button', { name: /check now/i }));
    fireEvent.click(screen.getByRole('button', { name: '90d' }));
    await waitFor(() => expect(api.getPriceHistory).toHaveBeenCalledTimes(2));
    finish({ ...KETTLE, store_checks: {} });
    await waitFor(() => expect(api.getPriceHistory).toHaveBeenCalledTimes(3));
    expect(vi.mocked(api.getPriceHistory).mock.calls.map(c => c[1])).toEqual(['30d', '90d', '90d']);
  });

  it("an item's price context stays, with a note, when reading it again fails", async () => {
    const win = { min: 31, median: 44 };
    vi.mocked(api.getTrackerPriceStats).mockResolvedValueOnce({
      span_days: 10, low_alert_mode: 'all', suggested_threshold: null, threshold_staleness: null, days_compared_90d: null,
      windows: { w30: win, w90: win, all: win },
    } as never).mockRejectedValueOnce(DOWN);
    const { rerender } = render(<PriceContext tracker={KETTLE} onTrackerUpdated={() => {}} />);
    await screen.findByRole('combobox', { name: 'Record lows' });
    rerender(<PriceContext tracker={{ ...KETTLE, last_price: 39 }} onTrackerUpdated={() => {}} />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/may be out of date/);
    expect(screen.getByRole('combobox', { name: 'Record lows' })).toBeInTheDocument();
    expect(screen.getAllByText('$31.00')).toHaveLength(3);
  });
});

describe('part of a page that fails leaves the rest', () => {
  const lamp = { ...PROJECT, id: 4, name: 'Made-up lamp corner' };
  beforeEach(() => { vi.mocked(api.listProjects).mockResolvedValue([PROJECT, lamp]); });

  it('Projects: the others show, and the one that failed is named, not shown as empty', async () => {
    vi.mocked(api.getProject).mockImplementationOnce(() => Promise.reject(DOWN));
    show(<Projects />);
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load Made-up desk.");
    expect(screen.getByRole('heading', { name: 'Made-up lamp corner' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Made-up desk' })).toBeNull();
    tryAgain();
    expect(await screen.findByRole('heading', { name: 'Made-up desk' })).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('Projects: while one is being created, neither the list nor Create can be pressed', async () => {
    let finish: (p: Project) => void = () => {};
    vi.mocked(api.createProject).mockReturnValueOnce(new Promise(r => { finish = r; }));
    show(<Projects />);
    await screen.findByRole('heading', { name: 'Made-up desk' });
    fireEvent.click(screen.getByRole('button', { name: '+ New Project' }));
    fireEvent.change(screen.getByPlaceholderText(/project name/i), { target: { value: 'Made-up shed' } });
    fireEvent.change(screen.getByPlaceholderText(/target total/i), { target: { value: '90' } });
    const shed = { ...PROJECT, id: 5, name: 'Made-up shed' };
    vi.mocked(api.listProjects).mockResolvedValue([shed, PROJECT, lamp]);
    fireEvent.click(screen.getByRole('button', { name: 'Create' }));
    for (const name of ['Active', 'Archived', 'Create']) expect(screen.getByRole('button', { name })).toBeDisabled();
    finish(shed);
    expect(await screen.findByRole('heading', { name: 'Made-up shed' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Archived' })).toBeEnabled());
    expect(api.createProject).toHaveBeenCalledTimes(1);
  });

  it('Projects: one deleted meanwhile is just gone', async () => {
    vi.mocked(api.getProject).mockImplementationOnce(() => Promise.reject(Object.assign(new Error('Gone'), { status: 404 })));
    show(<Projects />);
    expect(await screen.findByRole('heading', { name: 'Made-up lamp corner' })).toBeInTheDocument();
    expect(screen.queryByText('Made-up desk')).toBeNull();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("an item shows without its purchases, and says they're missing", async () => {
    vi.mocked(api.listPurchases).mockRejectedValueOnce(DOWN);
    show(<TrackerDetail />, '/t/:id', '/t/7');
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load your purchases of this item.");
    expect(screen.getByRole('heading', { name: 'Made-up kettle' })).toBeInTheDocument();
  });
});

describe('something that is gone', () => {
  const gone = Object.assign(new Error('Tracker not found'), { status: 404 });
  it('a deleted tracker or project says so instead of offering a retry', async () => {
    vi.mocked(api.getTracker).mockRejectedValue(gone);
    vi.mocked(api.getProject).mockRejectedValue(gone);
    const item = show(<TrackerDetail />, '/t/:id', '/t/7');
    expect(await screen.findByText(/this item isn't here any more/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    item.unmount();
    show(<ProjectDetailPage />, '/p/:id', '/p/3');
    expect(await screen.findByText(/this project isn't here any more/i)).toBeInTheDocument();
  });
});

describe('Notifications', () => {
  it('are marked read only once they have loaded', async () => {
    vi.mocked(api.getNotificationHistory).mockRejectedValueOnce(DOWN);
    show(<Notifications />);
    await screen.findByRole('alert');
    expect(api.markNotificationsRead).not.toHaveBeenCalled();
    tryAgain();
    await waitFor(() => expect(api.markNotificationsRead).toHaveBeenCalledTimes(1));
  });
});

describe('Settings', () => {
  it('a failed load shows no blank form that could be saved over the real settings', async () => {
    vi.mocked(api.getSettings).mockRejectedValue(DOWN);
    show(<Settings />);
    expect(await screen.findByText(/Couldn't load your notification settings\./)).toBeInTheDocument();
    expect(await screen.findByText(/Couldn't load your weekly digest settings\./)).toBeInTheDocument();
    expect(await screen.findByText(/Couldn't load your push settings\./)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Discord' })).toBeNull();
  });
});

// Saves

describe('a failed save is shown', () => {
  const REFUSED = Object.assign(new Error('The target price must be more than 0.'), { status: 400 });

  it("an item's edit stays open with what was typed, and says why", async () => {
    vi.mocked(api.updateTracker).mockRejectedValueOnce(REFUSED).mockResolvedValueOnce(KETTLE);
    show(<TrackerDetail />, '/t/:id', '/t/7');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
    const name = screen.getByLabelText('Name');
    fireEvent.change(name, { target: { value: 'Made-up pot' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save your changes. The target price must be more than 0.");
    expect(name).toHaveValue('Made-up pot');
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['Pause', "Couldn't pause this item.", () => vi.mocked(api.updateTracker)],
    ['Delete', "Couldn't delete this item.", () => vi.mocked(api.deleteTracker)],
    ['+ Add to wishlist', "Couldn't add this to your wishlist.", () => vi.mocked(api.setTrackerWishlist)],
    ['Help me buy at this price', "Couldn't turn buying help on.", () => vi.mocked(api.setTrackerArm)],
  ] as Array<[string, string, () => { mockRejectedValueOnce: (e: unknown) => unknown }]>)('on an item, %s: says so and stays', async (name, text, call) => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.getTracker).mockResolvedValue({ ...KETTLE, url: 'https://www.amazon.com/dp/B0MADEUP01' });
    call().mockRejectedValueOnce(DOWN);
    show(<TrackerDetail />, '/t/:id', '/t/7');
    fireEvent.click(await screen.findByRole('button', { name, hidden: true }));
    expect(await screen.findByRole('alert', { hidden: true })).toHaveTextContent(`${text} The server had a problem.`);
    expect(screen.getByRole('heading', { name: 'Made-up kettle' })).toBeInTheDocument();
  });

  it('in Settings and the weekly digest, beside the button', async () => {
    vi.mocked(api.updateSettings).mockRejectedValue(DOWN);
    show(<Settings />);
    await screen.findByRole('heading', { name: 'Discord' });
    await screen.findByText('Send me a weekly digest');
    const saves = screen.getAllByRole('button', { name: 'Save' });
    for (const save of [saves[0], saves[saves.length - 1]]) {
      fireEvent.click(save);
      await waitFor(() => expect(screen.getAllByRole('alert').at(save === saves[0] ? 0 : -1)).toHaveTextContent(/^Couldn't save\./));
    }
    expect(screen.queryByText('Saved!')).toBeNull();
  });

  it('in Settings, an alert address the server does not send to is said beside it, until a good one is saved', async () => {
    const said = () => screen.queryByText(/Alert emails are off: we can't send to the address saved here/);
    vi.mocked(api.getSettings).mockResolvedValue({ email_recipient: 'Dana<dana@household.example>', email_recipient_refused: 'true' });
    vi.mocked(api.updateSettings).mockRejectedValueOnce(new Error('Invalid email address')).mockResolvedValue({});
    show(<Settings />);
    const field = await screen.findByDisplayValue('Dana<dana@household.example>');
    const save = within(field.closest('.rounded-xl') as HTMLElement).getByRole('button', { name: 'Save' });
    expect(said()).toBeInTheDocument();
    fireEvent.click(save);
    expect(await screen.findByText(/Couldn't save\. Invalid email address/)).toBeInTheDocument();
    expect(said()).toBeInTheDocument();
    fireEvent.change(field, { target: { value: 'dana@household.example' } });
    fireEvent.click(save);
    await waitFor(() => expect(said()).toBeNull());
  });
  it('in Settings, the wishlist card follows a changed display name', async () => {
    vi.mocked(api.updateSettings).mockResolvedValue({});
    show(<Settings />);
    expect(await screen.findByText('Guests see "A Wishlist".')).toBeInTheDocument();
    vi.mocked(api.getMyWishlist).mockResolvedValue({ items: [], count: 0, guest_name: 'Dana' });
    const box = screen.getByRole('checkbox', { name: /Show my display name/ });
    fireEvent.click(box);
    fireEvent.click(within(box.closest('.rounded-xl') as HTMLElement).getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Guests see "Dana\'s Wishlist".')).toBeInTheDocument();
  });

  it('in Settings, a wait between alerts that is not a whole number is refused before anything is sent', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ discord_cooldown_hours: '1.5' });
    show(<Settings />);
    await screen.findByRole('heading', { name: 'Discord' });
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' })[0]);
    expect(await screen.findByText(/The hours to wait must be a whole number/)).toBeInTheDocument();
    expect(api.updateSettings).not.toHaveBeenCalled();
  });

  it("a wishlist claim that worked isn't reported as failed when the list can't be read again", async () => {
    vi.mocked(api.getPublicWishlist).mockResolvedValueOnce({
      display_name: null, items: [{ tracker_id: 7, title: 'Made-up kettle', url: 'https://shop.example/kettle', last_price: 40, claimed: false }],
    } as never).mockRejectedValueOnce(new Error('NOT_FOUND'));
    vi.mocked(api.claimWishlistItem).mockResolvedValueOnce({ claim_token: 'made-up' });
    show(<WishlistPublic />, '/w/:token', '/w/t');
    fireEvent.click(await screen.findByRole('button', { name: /claim/i }));
    expect(await screen.findByText(/Claimed, but the list couldn't be refreshed/)).toBeInTheDocument();
    expect(screen.queryByText(/NOT_FOUND/)).toBeNull();
  });

  it("a purchase that couldn't be deleted leaves the list there", async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.listPurchases).mockResolvedValue({
      purchases: [{
        id: 1, tracker_id: 7, tracker_name: 'Made-up kettle', tracker_url: 'https://shop.example/kettle', seller_label: null, tracker_url_id: null,
        purchase_price: 40, first_price: 50, quantity: 1, purchased_at: '2026-01-02T12:00:00.000Z', created_at: '2026-01-02 15:00:00',
      }],
      total: 1,
    });
    vi.mocked(api.deletePurchase).mockRejectedValueOnce(DOWN);
    show(<Purchased />);
    fireEvent.click(await screen.findByTitle('Delete this purchase'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't delete that purchase.");
    expect(screen.getByText('Made-up kettle')).toBeInTheDocument();
  });

  it('a project change leaves the project there, and a target of 0 is refused with a reason', async () => {
    vi.mocked(api.updateProject).mockRejectedValueOnce(DOWN);
    show(<ProjectDetailPage />, '/p/:id', '/p/3');
    fireEvent.click(await screen.findByRole('button', { name: 'Archive' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't archive this project.");
    expect(screen.getByRole('heading', { name: 'Made-up desk' })).toBeInTheDocument();

    fireEvent.click(screen.getAllByText('$100.00')[0]);
    const input = screen.getByDisplayValue('100');
    fireEvent.change(input, { target: { value: '0' } });
    fireEvent.blur(input);
    expect(await screen.findByRole('alert')).toHaveTextContent('The target must be more than 0.');
    expect(api.updateProject).toHaveBeenCalledTimes(1);
  });

  it("an admin's change says what wasn't done", async () => {
    vi.mocked(api.getInvites).mockResolvedValue([
      { id: 1, code: 'made-up', created_by: 1, used_by: null, expires_at: null, created_at: '2026-01-01 00:00:00' } as InviteCode,
    ]);
    vi.mocked(api.deleteInvite).mockRejectedValueOnce(DOWN);
    show(<Admin />, '/x', '/x?tab=invites');
    fireEvent.click(await screen.findByTitle('Revoke invite'));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't revoke that invite.");
    expect(screen.getByText('made-up')).toBeInTheDocument();
  });

  it("record-low alerts: a save that worked shows the new choice; one that didn't says so", async () => {
    const stats = (low_alert_mode: 'all' | 'off') => ({
      span_days: 10, low_alert_mode, suggested_threshold: null, threshold_staleness: null, current_percentile_90d: null,
      windows: { w30: { min: 1, median: 2 }, w90: { min: 1, median: 2 }, all: { min: 1, median: 2 } },
    }) as never;
    vi.mocked(api.getTrackerPriceStats).mockResolvedValueOnce(stats('all')).mockResolvedValue(stats('off'));
    vi.mocked(api.updateTracker).mockRejectedValueOnce(DOWN);
    const { rerender } = render(<PriceContext tracker={KETTLE} onTrackerUpdated={t => rerender(<PriceContext tracker={t} onTrackerUpdated={() => {}} />)} />);
    const select = await screen.findByRole('combobox', { name: 'Record lows' });
    fireEvent.change(select, { target: { value: 'off' } });
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save.");
    expect(select).toHaveValue('all');
    vi.mocked(api.updateTracker).mockResolvedValueOnce({ ...KETTLE, low_alert_mode: 'off' } as Tracker);
    fireEvent.change(select, { target: { value: 'off' } });
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'Record lows' })).toHaveValue('off'));
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('"alerts off"', () => {
  const shown = async (settings: Record<string, string>) => {
    vi.mocked(api.getSettings).mockResolvedValue(settings);
    show(<Dashboard />);
    await screen.findByText('Made-up kettle');
    await new Promise(r => setTimeout(r, 20));
    return screen.queryByText('alerts off') !== null;
  };

  it('shows when there is no channel at all', async () => {
    expect(await shown({})).toBe(true);
  });
  it.each(['discord_webhook_url', 'ntfy_url', 'generic_webhook_url', 'email_recipient'])('not with %s set', async key => {
    expect(await shown({ [key]: 'made-up' })).toBe(false);
  });
  it("with an email address the server doesn't send to", async () => {
    expect(await shown({ email_recipient: 'made-up', email_recipient_refused: 'true' })).toBe(true);
  });
  it('not with push turned on in a browser', async () => {
    vi.mocked(api.listWebPushDevices).mockResolvedValue([{ id: 1, device_label: null, created_at: '2026-01-01 00:00:00', last_used_at: null }]);
    expect(await shown({})).toBe(false);
  });
  it("not when the push devices can't be read: never claimed without knowing", async () => {
    vi.mocked(api.listWebPushDevices).mockRejectedValue(DOWN);
    expect(await shown({})).toBe(false);
  });
  it('a store page goes by the same rule', async () => {
    vi.mocked(api.getSettings).mockResolvedValue({ email_recipient: 'a@example.com' });
    const page = show(<Category />, '/s/:domain', '/s/shop.example');
    await screen.findByText('Made-up kettle');
    expect(screen.queryByText('alerts off')).toBeNull();
    page.unmount();
    vi.mocked(api.getSettings).mockResolvedValue({});
    show(<Category />, '/s/:domain', '/s/shop.example');
    expect(await screen.findByText('alerts off')).toBeInTheDocument();
  });
});
