import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import PurchasedBanner from './PurchasedBanner';
import type { Purchase } from '../types';

const purchase: Purchase = {
  id: 1, tracker_id: 1, tracker_url_id: null, purchase_price: 40, quantity: 2, first_price: 50,
  purchased_at: '2026-05-12T12:00:00Z', created_at: '2026-05-12T12:00:00Z',
};

describe('PurchasedBanner', () => {
  it('a US purchase reads in dollars, as before', () => {
    render(<PurchasedBanner purchase={purchase} totalPurchases={1} />);
    expect(screen.getByText('$20.00')).toBeInTheDocument();
    expect(screen.getByText(/2 × \$40\.00/)).toBeInTheDocument();
  });

  it("a purchase from a regional store reads in its currency", () => {
    render(<PurchasedBanner purchase={purchase} totalPurchases={1} currency="GBP" />);
    expect(screen.getByText('£20.00')).toBeInTheDocument();
    expect(screen.getByText(/2 × £40\.00/)).toBeInTheDocument();
    expect(screen.queryByText(/\$\d/)).toBeNull();
  });
});
