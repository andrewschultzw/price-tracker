import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import WishlistPublic from './WishlistPublic';
import * as api from '../api';

function renderAtToken(token: string) {
  return render(
    <MemoryRouter initialEntries={[`/wishlist/${token}`]}>
      <Routes>
        <Route path="/wishlist/:token" element={<WishlistPublic />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('WishlistPublic', () => {
  it('renders the empty state when the wishlist has no items', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: 'Alice',
      items: [],
    });
    renderAtToken('wl_x');
    expect(
      await screen.findByText(/No items yet — the owner hasn't added anything/i),
    ).toBeInTheDocument();
    expect(screen.getByText(/Alice's Wishlist/)).toBeInTheDocument();
  });

  it('an item with no new price says so instead of showing a price', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({ display_name: 'Alice', items: [{
      tracker_id: 1, name: 'Lamp', url: 'https://store.example/lamp', last_price: null, price_condition: null, no_new_price: true,
      ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: false,
    }] } as Awaited<ReturnType<typeof api.getPublicWishlist>>);
    renderAtToken('wl_x');
    expect(await screen.findByText('No new price at the moment')).toBeInTheDocument();
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it('an item with no new store has no link', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({ display_name: 'Alice', items: [{
      tracker_id: 1, name: 'Lamp', url: null, last_price: null, price_condition: null, no_new_price: true,
      ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: false,
    }] });
    renderAtToken('wl_x');
    const card = (await screen.findByText('Lamp')).parentElement!;
    expect(card.querySelector('a, .lucide-external-link')).toBeNull();
    expect(screen.getByRole('button', { name: /Claim this gift/ })).toBeEnabled();
  });

  it("moving to another wishlist shows it as loading, never the first one's items or claims", async () => {
    vi.spyOn(api, 'getPublicWishlist').mockImplementation(token => token === 'wl_first'
      ? Promise.resolve({ display_name: 'Alice', items: [{
        tracker_id: 1, name: 'First Thing', url: 'https://store.example/first', last_price: 5,
        ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: true,
      }] } as Awaited<ReturnType<typeof api.getPublicWishlist>>)
      : new Promise(() => {}));
    localStorage.setItem('wishlist_claim_wl_first_1', 'made-up-claim');
    let go: (to: string) => void = () => {};
    function Nav() { go = useNavigate(); return null; }
    render(
      <MemoryRouter initialEntries={['/wishlist/wl_first']}>
        <Routes>
          <Route path="/wishlist/:token" element={<><WishlistPublic /><Nav /></>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('First Thing')).toBeInTheDocument();
    expect(screen.getByText(/You claimed this/)).toBeInTheDocument();
    act(() => go('/wishlist/wl_second'));
    expect(screen.queryByText('First Thing')).toBeNull();
    expect(screen.queryByText(/You claimed this/)).toBeNull();
  });

  it("another wishlist's item with the same id isn't shown as claimed by you", async () => {
    // Both lists have a tracker 1, claimed; this browser claimed only the first's.
    vi.spyOn(api, 'getPublicWishlist').mockImplementation(token => Promise.resolve({
      display_name: token === 'wl_first' ? 'Alice' : 'Bob',
      items: [{
        tracker_id: 1, name: token === 'wl_first' ? 'First Thing' : 'Second Thing',
        url: 'https://store.example/thing', last_price: 5,
        ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: true,
      }],
    } as Awaited<ReturnType<typeof api.getPublicWishlist>>));
    localStorage.setItem('wishlist_claim_wl_first_1', 'made-up-claim');
    let go: (to: string) => void = () => {};
    function Nav() { go = useNavigate(); return null; }
    render(
      <MemoryRouter initialEntries={['/wishlist/wl_first']}>
        <Routes>
          <Route path="/wishlist/:token" element={<><WishlistPublic /><Nav /></>} />
        </Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('First Thing')).toBeInTheDocument();
    expect(screen.getByText(/You claimed this/)).toBeInTheDocument();
    act(() => go('/wishlist/wl_second'));
    expect(await screen.findByText('Second Thing')).toBeInTheDocument();
    expect(screen.getByText('Already claimed by someone')).toBeInTheDocument();
    expect(screen.queryByText(/You claimed this/)).toBeNull();
  });

  it('renders items + Claim button on un-claimed items', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: null,
      items: [
        {
          tracker_id: 1,
          name: 'Cool Thing',
          url: 'https://store.example/cool',
          last_price: 49.99,
          ai_verdict_tier: 'BUY',
          ai_verdict_reason: '31% below its usual $72.00.',
          is_claimed: false,
        },
      ],
    });
    renderAtToken('wl_x');
    expect(await screen.findByText('Cool Thing')).toBeInTheDocument();
    expect(screen.getByText('$49.99')).toBeInTheDocument();
    expect(screen.getByText('Good price')).toBeInTheDocument();
    expect(screen.getByText('31% below its usual $72.00.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Claim this gift/i })).toBeInTheDocument();
    // No display_name → "A Wishlist"
    expect(screen.getByText(/A Wishlist/)).toBeInTheDocument();
  });

  it("shows each item's price in its store's currency", async () => {
    const item = (tracker_id: number, name: string, url: string, last_price: number) => ({
      tracker_id, name, url, last_price, ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: false,
    });
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: null,
      items: [
        item(1, 'Made-up Kettle', 'https://www.amazon.co.uk/dp/B0MADEUP01', 24.5),
        item(2, 'Made-up Lamp', 'https://store.example/lamp', 30),
      ],
    } as Awaited<ReturnType<typeof api.getPublicWishlist>>);
    renderAtToken('wl_x');
    expect(await screen.findByText('£24.50')).toBeInTheDocument();
    expect(screen.getByText('$30.00')).toBeInTheDocument();
  });

  it("goes by the server's currency for an item on a share link", async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: null,
      items: [{
        tracker_id: 1, name: 'Made-up Kettle', url: 'https://amzn.eu/d/madeUp1', last_price: 24.5,
        ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: false, currency: 'EUR',
      }],
    } as Awaited<ReturnType<typeof api.getPublicWishlist>>);
    renderAtToken('wl_x');
    expect(await screen.findByText('€24.50')).toBeInTheDocument();
  });

  it('renders "Already claimed" on items the visitor has not claimed', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: 'Alice',
      items: [
        {
          tracker_id: 1,
          name: 'Already Gone',
          url: 'https://x',
          last_price: 10,
          ai_verdict_tier: null,
          ai_verdict_reason: null,
          is_claimed: true,
        },
      ],
    });
    renderAtToken('wl_x');
    expect(await screen.findByText(/Already claimed by someone/i)).toBeInTheDocument();
  });

  it('renders "You claimed this — undo" when localStorage has a matching claim_token', async () => {
    localStorage.setItem('wishlist_claim_wl_x_1', 'wc_mine');
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: 'Alice',
      items: [
        {
          tracker_id: 1,
          name: 'My Pick',
          url: 'https://x',
          last_price: 25,
          ai_verdict_tier: null,
          ai_verdict_reason: null,
          is_claimed: true,
        },
      ],
    });
    renderAtToken('wl_x');
    expect(
      await screen.findByRole('button', { name: /You claimed this — undo/i }),
    ).toBeInTheDocument();
  });

  it('claim flow calls API + persists claim_token in localStorage', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({
      display_name: 'Alice',
      items: [
        {
          tracker_id: 7,
          name: 'Pick Me',
          url: 'https://x',
          last_price: 30,
          ai_verdict_tier: null,
          ai_verdict_reason: null,
          is_claimed: false,
        },
      ],
    });
    const claimSpy = vi.spyOn(api, 'claimWishlistItem').mockResolvedValue({
      claim_token: 'wc_returned',
    });
    renderAtToken('wl_x');
    const btn = await screen.findByRole('button', { name: /Claim this gift/i });
    fireEvent.click(btn);
    await waitFor(() => expect(claimSpy).toHaveBeenCalledWith('wl_x', 7));
    expect(localStorage.getItem('wishlist_claim_wl_x_7')).toBe('wc_returned');
  });

  it('renders the 404 state when getPublicWishlist throws NOT_FOUND', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockRejectedValue(new Error('NOT_FOUND'));
    renderAtToken('wl_bad');
    expect(
      await screen.findByText(/This wishlist link isn't valid/i),
    ).toBeInTheDocument();
  });
});
