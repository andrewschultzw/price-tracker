import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Purchased from './Purchased';
import * as api from '../api';

vi.mock('../api');

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('Purchased admin page', () => {
  it('renders header stats and purchase rows', async () => {
    vi.mocked(api.listPurchases).mockResolvedValue({
      purchases: [{
        id: 1, tracker_id: 1, tracker_name: 'Widget', tracker_url: 'https://e.com',
        // Server aliases tracker_urls.url AS seller_label — so this is a URL.
        seller_label: 'https://www.amazon.com/dp/abc',
        purchase_price: 40, first_price: 100, quantity: 2,
        purchased_at: '2026-05-12T00:00:00Z', created_at: '2026-05-12T00:00:00Z', tracker_url_id: null,
      }],
      total: 1,
    });
    render(<MemoryRouter><Purchased /></MemoryRouter>);
    await waitFor(() => screen.getByText('Widget'));
    // (100 - 40) * 2 = 120 savings; appears under TOTAL SAVED stat, avg
    // stat, and the row's Saved column for a single-purchase list.
    expect(screen.getAllByText(/\$120\.00/).length).toBeGreaterThan(0);
    expect(screen.getByText(/TOTAL SAVED/i)).toBeInTheDocument();
    // Seller label is derived from the URL hostname.
    expect(screen.getByText('amazon.com')).toBeInTheDocument();
  });

  it("shows each purchase in its store's currency, and totals each currency apart", async () => {
    const row = (id: number, purchase_price: number, first_price: number, extra: Record<string, unknown>) => ({
      id, tracker_id: id, tracker_name: `Made-up ${id}`, tracker_url: 'https://shop.example/w', seller_label: null,
      purchase_price, first_price, quantity: 1, purchased_at: '2026-05-12T00:00:00Z', created_at: '2026-05-12T00:00:00Z',
      tracker_url_id: null, ...extra,
    });
    vi.mocked(api.listPurchases).mockResolvedValue({
      purchases: [
        // The server says the currency (a share link's store)...
        row(1, 20, 30, { tracker_url: 'https://amzn.eu/d/madeUp1', currency: 'GBP' }),
        // ...an older server doesn't: the seller's link decides.
        row(2, 15, 17, { seller_label: 'https://www.amazon.co.uk/dp/B0MADEUP02' }),
        row(3, 40, 50, {}),
      ],
      total: 3,
    });
    render(<MemoryRouter><Purchased /></MemoryRouter>);
    await screen.findByText('Made-up 1');
    expect(screen.getByText('£20.00')).toBeInTheDocument();
    expect(screen.getByText('£30.00')).toBeInTheDocument();
    expect(screen.getByText('£17.00')).toBeInTheDocument();
    expect(screen.getByText('$40.00')).toBeInTheDocument();
    // Saved: £10 + £2 and $10; averages £6 and $10.
    expect(screen.getByText('$10.00 + £12.00')).toBeInTheDocument();
    expect(screen.getByText('$10.00 + £6.00')).toBeInTheDocument();
  });

  it('renders an empty state when there are no purchases', async () => {
    vi.mocked(api.listPurchases).mockResolvedValue({ purchases: [], total: 0 });
    render(<MemoryRouter><Purchased /></MemoryRouter>);
    await waitFor(() => screen.getByText(/no purchases yet/i));
  });
});
