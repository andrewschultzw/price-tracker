import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import * as api from '../api';
import type { Tracker } from '../types';
import PurchaseModal from '../components/PurchaseModal';
import PurchasedBanner from '../components/PurchasedBanner';
import AffiliateDisclosure from '../components/AffiliateDisclosure';
import Purchased from './Purchased';
import Savings from './Savings';

// The real components, on a browser in a US time zone, in the evening:
// 8:30 PM on January 2 in Chicago is already January 3 in UTC.
vi.mock('../api');
// The footer's savings line is for signed-in users.
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: { id: 1 } }) }));

const tracker = { id: 1, name: 'Made-up kettle', last_price: 40 } as unknown as Tracker;

beforeEach(() => {
  vi.stubEnv('TZ', 'America/Chicago');
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-01-03T02:30:00Z') });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it('this file really runs in a US time zone', () => {
  expect(new Date().getDate()).toBe(2);
});

describe('logging a purchase on a US evening', () => {
  it("offers today, saves that day, and shows it back as that day", async () => {
    const onSubmit = vi.fn<(v: { purchased_at: string }) => Promise<void>>(() => Promise.resolve());
    render(<PurchaseModal tracker={tracker} firstPrice={50} onClose={() => {}} onSubmit={onSubmit} />);
    expect(screen.getByLabelText('date')).toHaveValue('2026-01-02');
    fireEvent.click(screen.getByText(/confirm purchase/i));
    await waitFor(() => expect(onSubmit).toHaveBeenCalled());

    const { purchased_at } = onSubmit.mock.calls[0][0];
    // Noon UTC, not Chicago's midnight: the same day on nearly every clock.
    expect(purchased_at).toBe('2026-01-02T12:00:00.000Z');
    const purchase = {
      id: 1, tracker_id: 1, tracker_url_id: null, purchase_price: 40, quantity: 1, first_price: 50,
      purchased_at, created_at: '2026-01-03 02:30:00',
    };
    render(<PurchasedBanner purchase={purchase} totalPurchases={1} />);
    expect(screen.getByText(/Purchased on Jan 2, 2026/)).toBeInTheDocument();
  });
});

describe('reading dates in a US time zone', () => {
  it('Purchased shows the picked day, for old and new purchases', async () => {
    const row = (id: number, purchased_at: string, created_at: string) => ({
      id, tracker_id: id, tracker_name: `Made-up ${id}`, tracker_url: 'https://shop.example/w', seller_label: null,
      purchase_price: 40, first_price: 50, quantity: 1, tracker_url_id: null, purchased_at, created_at,
    });
    vi.mocked(api.listPurchases).mockResolvedValue({
      purchases: [
        row(1, '2025-12-20T12:00:00.000Z', '2025-12-20 15:00:00'),
        row(2, '2025-12-15T00:00:00.000Z', '2025-12-15 15:00:00'),
      ],
      total: 2,
    });
    render(<MemoryRouter><Purchased /></MemoryRouter>);
    await screen.findByText('Made-up 1');
    const shown = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12).toLocaleDateString();
    expect(screen.getByText(shown(2025, 12, 20))).toBeInTheDocument();
    expect(screen.getByText(shown(2025, 12, 15))).toBeInTheDocument();
  });

  it('a first purchase on the 1st counts "since" that month, on the savings page and in the footer', async () => {
    vi.mocked(api.getSavings).mockResolvedValue({
      total_saved: 10, purchase_count: 1, since: '2025-11-01T00:00:00.000Z', monthly: [{ month: '2025-11', saved: 10 }],
    });
    render(<MemoryRouter><Savings /><AffiliateDisclosure /></MemoryRouter>);
    expect(await screen.findByText(/since November 2025/)).toBeInTheDocument();
    expect(await screen.findByText(/since Nov 2025/)).toBeInTheDocument();
  });
});
