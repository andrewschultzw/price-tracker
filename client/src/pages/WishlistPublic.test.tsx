import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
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

describe("the owner's own list", () => {
  const item = (is_claimed?: boolean) => ({
    tracker_id: 1, name: 'Made-up Lamp', url: 'https://store.example/lamp', last_price: 30,
    ai_verdict_tier: null, ai_verdict_reason: null, ...(is_claimed !== undefined && { is_claimed }),
  });
  const own = { display_name: 'Alice', own_list: true, items: [item()] };

  it('shows the items without claims or claim buttons, even with a claim kept in this browser', async () => {
    localStorage.setItem('wishlist_claim_wl_x_1', 'made-up-claim');
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue(own);
    renderAtToken('wl_x');
    expect(await screen.findByText('Made-up Lamp')).toBeInTheDocument();
    expect(screen.getByText('$30.00')).toBeInTheDocument();
    expect(screen.getByText("This is your own list, so we don't show what was claimed.")).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByText('Sign in')).toBeNull();
  });

  it("replaces a guest's view once the server says whose list it is", async () => {
    vi.spyOn(api, 'getPublicWishlist')
      .mockResolvedValueOnce({ display_name: 'Alice', items: [item(false)] }).mockResolvedValue(own);
    vi.spyOn(api, 'claimWishlistItem').mockRejectedValue(
      Object.assign(new Error("This is your own list, so you can't claim from it."), { status: 403, code: 'own_wishlist' }));
    renderAtToken('wl_x');
    fireEvent.click(await screen.findByRole('button', { name: /Claim this gift/ }));
    expect(await screen.findByText(/we don't show what was claimed/)).toBeInTheDocument();
    expect(screen.getByText(/you can't claim from it/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it("a guest's answer that arrives late doesn't replace the owner's view", async () => {
    let late: (data: api.PublicWishlist) => void = () => {};
    vi.spyOn(api, 'getPublicWishlist')
      .mockResolvedValueOnce({ display_name: 'Alice', items: [item(false), { ...item(false), tracker_id: 2 }] })
      .mockReturnValueOnce(new Promise(r => { late = r; }))
      .mockResolvedValue(own);
    vi.spyOn(api, 'claimWishlistItem').mockResolvedValueOnce({ claim_token: 'made-up' })
      .mockRejectedValue(Object.assign(new Error('Your own list'), { status: 403, code: 'own_wishlist' }));
    renderAtToken('wl_x');
    fireEvent.click((await screen.findAllByRole('button', { name: /Claim this gift/ }))[0]);
    await screen.findByRole('button', { name: /You claimed this/ });
    fireEvent.click(screen.getByRole('button', { name: /Claim this gift/ }));
    await screen.findByText(/we don't show what was claimed/);
    await act(async () => late({ display_name: 'Alice', items: [item(true)] }));
    expect(screen.getByText(/we don't show what was claimed/)).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('a sign-in that has ended: signing in leads back here, or the list opens as a guest', async () => {
    vi.spyOn(api, 'getPublicWishlist')
      .mockRejectedValueOnce(Object.assign(new Error('Your sign-in has run out.'), { status: 401, code: api.SIGN_IN_ENDED }))
      .mockResolvedValue({ display_name: 'Alice', items: [item(true)] });
    const forget = vi.spyOn(api, 'forgetEndedSignIn').mockResolvedValue();
    function Login() { return <p>back to {(useLocation().state as { from: string }).from}</p>; }
    const show = () => render(
      <MemoryRouter initialEntries={['/wishlist/wl_x']}>
        <Routes>
          <Route path="/wishlist/:token" element={<WishlistPublic />} />
          <Route path="/login" element={<Login />} />
        </Routes>
      </MemoryRouter>,
    );
    const { unmount } = show();
    fireEvent.click(await screen.findByRole('button', { name: 'Sign out and open it as a guest' }));
    expect(await screen.findByText('Already claimed by someone')).toBeInTheDocument();
    expect(forget).toHaveBeenCalledTimes(1);
    unmount();
    // "Sign in" is the one main button; trying again couldn't help.
    vi.mocked(api.getPublicWishlist)
      .mockRejectedValueOnce(Object.assign(new Error('Your sign-in has run out.'), { status: 401, code: api.SIGN_IN_ENDED }));
    show();
    await screen.findByRole('button', { name: 'Sign out and open it as a guest' });
    fireEvent.click(screen.getByRole('link', { name: 'Sign in' }));
    expect(screen.getByText('back to /wishlist/wl_x')).toBeInTheDocument();
  });

  it('a claim or a way in that finishes after moving to another list leaves that list alone', async () => {
    let claimed: (r: { claim_token: string }) => void = () => {};
    let failed: (err: Error) => void = () => {};
    vi.spyOn(api, 'getPublicWishlist').mockImplementation(token =>
      token === 'wl_first' ? Promise.resolve({ display_name: 'Alice', items: [item(false)] })
        : token === 'wl_ended' ? Promise.reject(Object.assign(new Error('Over'), { code: api.SIGN_IN_ENDED }))
          : Promise.resolve({ display_name: 'Bob', items: [item(false)] }));
    vi.spyOn(api, 'claimWishlistItem').mockReturnValue(new Promise(r => { claimed = r; }));
    vi.spyOn(api, 'forgetEndedSignIn').mockReturnValue(new Promise((_, reject) => { failed = reject; }));
    let go: (to: string) => void = () => {};
    function Nav() { go = useNavigate(); return null; }
    render(
      <MemoryRouter initialEntries={['/wishlist/wl_first']}>
        <Routes>
          <Route path="/wishlist/:token" element={<><WishlistPublic /><Nav /></>} />
        </Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('button', { name: /Claim this gift/ }));
    act(() => go('/wishlist/wl_second'));
    await screen.findByText("Bob's Wishlist");
    await act(async () => claimed({ claim_token: 'made-up' }));
    expect(screen.getByText("Bob's Wishlist")).toBeInTheDocument();
    act(() => go('/wishlist/wl_ended'));
    fireEvent.click(await screen.findByRole('button', { name: /as a guest/ }));
    act(() => go('/wishlist/wl_second'));
    await screen.findByText("Bob's Wishlist");
    await act(async () => failed(new Error('Made-up outage')));
    expect(screen.getByText("Bob's Wishlist")).toBeInTheDocument();
  });

  it('giving up the sign-in fails: the page says why, and the way in stays', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockRejectedValue(Object.assign(new Error('Over'), { code: api.SIGN_IN_ENDED }));
    vi.spyOn(api, 'forgetEndedSignIn').mockRejectedValue(new Error('Made-up outage'));
    renderAtToken('wl_x');
    fireEvent.click(await screen.findByRole('button', { name: /as a guest/ }));
    expect(await screen.findByText('Made-up outage')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /as a guest/ })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });

  it('no way to open it as a guest after any other failure', async () => {
    vi.spyOn(api, 'getPublicWishlist').mockRejectedValue(new Error('Made-up outage'));
    renderAtToken('wl_x');
    expect(await screen.findByText('Made-up outage')).toBeInTheDocument();
    expect(screen.queryByText(/as a guest/)).toBeNull();
  });
});

describe('stock', () => {
  it('"Out of stock" only when the server knows it; otherwise the price, or that there is none', async () => {
    const item = (tracker_id: number, name: string, over: Partial<api.PublicWishlistItem>) => ({
      tracker_id, name, url: null, last_price: 30, ai_verdict_tier: null, ai_verdict_reason: null, is_claimed: false, ...over,
    });
    vi.spyOn(api, 'getPublicWishlist').mockResolvedValue({ display_name: null, items: [
      item(1, 'Lamp', { out_of_stock: false }),
      item(2, 'Kettle', { out_of_stock: true, no_new_price: true, last_price: null }),
      item(3, 'Chair', { no_new_price: true, last_price: null }),
    ] });
    renderAtToken('wl_x');
    const priceOf = async (name: string) => (await screen.findByRole('heading', { name })).nextElementSibling!.textContent;
    expect(await priceOf('Lamp')).toBe('$30.00');
    expect(await priceOf('Kettle')).toBe('Out of stock');
    expect(await priceOf('Chair')).toBe('No new price at the moment');
  });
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
