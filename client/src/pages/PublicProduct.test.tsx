import { describe, it, expect, beforeEach, vi } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route, useLocation, useNavigate } from 'react-router-dom';
import PublicProduct from './PublicProduct';
import { AuthProvider } from '../context/AuthContext';
import * as api from '../api';

// The page reads AuthContext (signed-in visitors don't get the "Sign in for
// alerts" prompt), so it needs a provider; these tests are anonymous visitors.
function renderAt(path: string) {
  vi.spyOn(api, 'getSetupStatus').mockResolvedValue({ needsSetup: false, hasSetupToken: false });
  vi.spyOn(api, 'getMe').mockRejectedValue(new Error('Not authenticated'));
  return render(
    <MemoryRouter initialEntries={[path]}>
      <AuthProvider>
        <Routes>
          <Route path="/p/:slug" element={<PublicProduct />} />
        </Routes>
      </AuthProvider>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  // Clean meta tags between tests so document.head doesn't bleed state.
  document.querySelectorAll('meta[name="description"], meta[property="og:title"], meta[property="og:type"], meta[property="og:description"]')
    .forEach(el => el.remove());
  document.title = '';
});

describe('PublicProduct', () => {
  it('renders display_name and lowest current price on success', async () => {
    vi.spyOn(api, 'getPublicProduct').mockResolvedValue({
      slug: 'samsung-990-pro-4tb-a3b9c2',
      display_name: 'Samsung 990 Pro 4TB',
      normalized_url: 'amazon.com/dp/B0CKGVDJL2',
      product_url: null,
      lowest_current_price: 279,
      lowest_ever_price: 259,
      sample_count: 612,
      first_observed: '2026-01-15',
      price_history: [
        { date: '2026-04-01', price: 309.99 },
        { date: '2026-04-02', price: 305.5 },
      ],
    });
    renderAt('/p/samsung-990-pro-4tb-a3b9c2');
    expect(await screen.findByRole('heading', { name: 'Samsung 990 Pro 4TB' })).toBeInTheDocument();
    expect(screen.getByText('$279.00')).toBeInTheDocument();
    expect(screen.getByText('$259.00')).toBeInTheDocument();
    expect(screen.getByText('612')).toBeInTheDocument();
  });

  it.each([
    ['amazon.co.uk/dp/B0MADEUP01', '£279.00', '£259.00'],
    ['amazon.de/dp/B0MADEUP01', '€279.00', '€259.00'],
    ['amazon.ca/dp/B0MADEUP01', 'CA$279.00', 'CA$259.00'],
  ])('a regional store (%s) shows its prices in its own currency, not "$"', async (key, current, ever) => {
    vi.spyOn(api, 'getPublicProduct').mockResolvedValue({
      slug: 'made-up-widget-a1', display_name: 'Made-up Widget', normalized_url: key, product_url: null,
      lowest_current_price: 279, lowest_ever_price: 259, sample_count: 3, first_observed: '2026-01-15',
      price_history: [],
    });
    renderAt('/p/made-up-widget-a1');
    expect(await screen.findByText(current)).toBeInTheDocument();
    expect(screen.getByText(ever)).toBeInTheDocument();
    expect(screen.queryByText('$279.00')).toBeNull();
  });

  it("links the product to the store (a community deal's URL is clickable)", async () => {
    vi.spyOn(api, 'getPublicProduct').mockResolvedValue({
      slug: 'widget-bbbbbb',
      display_name: 'Widget',
      normalized_url: 'shop.example/products/widget-abc',
      product_url: 'https://www.shop.example/Products/Widget-ABC',
      lowest_current_price: 10,
      lowest_ever_price: 9,
      sample_count: 3,
      first_observed: '2026-01-01',
      price_history: [],
    });
    renderAt('/p/widget-bbbbbb');
    const link = await screen.findByRole('link', { name: /shop\.example\/products\/widget-abc/ });
    expect(link).toHaveAttribute('href', 'https://www.shop.example/Products/Widget-ABC');
    expect(link).toHaveAttribute('target', '_blank');
    expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('keeps a non-http product_url as plain text', async () => {
    vi.spyOn(api, 'getPublicProduct').mockResolvedValue({
      slug: 'widget-cccccc',
      display_name: 'Widget',
      normalized_url: 'shop.example/products/widget-abc',
      product_url: 'javascript:alert(1)',
      lowest_current_price: 10,
      lowest_ever_price: 9,
      sample_count: 3,
      first_observed: '2026-01-01',
      price_history: [],
    });
    renderAt('/p/widget-cccccc');
    expect(await screen.findByText('shop.example/products/widget-abc')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /shop\.example/ })).toBeNull();
  });

  it("puts the page's current slug in the address bar when an old one was followed", async () => {
    const getProduct = vi.spyOn(api, 'getPublicProduct');
    // The reload for the current slug never answers: the product on screen
    // can only be the first answer's.
    getProduct.mockReturnValue(new Promise(() => {}));
    getProduct.mockResolvedValueOnce({
      slug: 'made-up-widget-abc123',
      display_name: 'Made-up Widget',
      normalized_url: 'shop.example/products/widget',
      product_url: null,
      lowest_current_price: 10,
      lowest_ever_price: 9,
      sample_count: 2,
      first_observed: '2026-01-01',
      price_history: [],
    });
    let pathname = '';
    function WhereAmI() {
      pathname = useLocation().pathname;
      return null;
    }
    vi.spyOn(api, 'getSetupStatus').mockResolvedValue({ needsSetup: false, hasSetupToken: false });
    vi.spyOn(api, 'getMe').mockRejectedValue(new Error('Not authenticated'));
    render(
      <MemoryRouter initialEntries={['/p/0123456789ab']}>
        <AuthProvider>
          <Routes>
            <Route path="/p/:slug" element={<><PublicProduct /><WhereAmI /></>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Made-up Widget' })).toBeInTheDocument();
    await waitFor(() => expect(pathname).toBe('/p/made-up-widget-abc123'));
    expect(getProduct).toHaveBeenCalledWith('0123456789ab');
    // The product stays on screen across the move: no "loading" in between.
    expect(screen.getByRole('heading', { name: 'Made-up Widget' })).toBeInTheDocument();
  });

  it('an in-app move to another product page stays there while it loads', async () => {
    const product = (slug: string, name: string) => ({
      slug, display_name: name, normalized_url: `shop.example/products/${slug}`, product_url: null,
      lowest_current_price: 10, lowest_ever_price: 9, sample_count: 2, first_observed: '2026-01-01', price_history: [],
    });
    let releaseB: (v: ReturnType<typeof product>) => void = () => {};
    vi.spyOn(api, 'getPublicProduct').mockImplementation(slug =>
      slug === 'made-up-first-aaaaaa'
        ? Promise.resolve(product('made-up-first-aaaaaa', 'Made-up First'))
        : new Promise(resolve => { releaseB = resolve; }),
    );
    let pathname = '';
    let go: (to: string) => void = () => {};
    function Harness() {
      pathname = useLocation().pathname;
      go = useNavigate();
      return null;
    }
    vi.spyOn(api, 'getSetupStatus').mockResolvedValue({ needsSetup: false, hasSetupToken: false });
    vi.spyOn(api, 'getMe').mockRejectedValue(new Error('Not authenticated'));
    render(
      <MemoryRouter initialEntries={['/p/made-up-first-aaaaaa']}>
        <AuthProvider>
          <Routes>
            <Route path="/p/:slug" element={<><PublicProduct /><Harness /></>} />
          </Routes>
        </AuthProvider>
      </MemoryRouter>,
    );
    expect(await screen.findByRole('heading', { name: 'Made-up First' })).toBeInTheDocument();
    act(() => go('/p/made-up-second-bbbbbb'));
    // The new address shows as loading at once, never the first product.
    expect(screen.queryByRole('heading', { name: 'Made-up First' })).toBeNull();
    await act(async () => { await Promise.resolve(); });
    expect(pathname).toBe('/p/made-up-second-bbbbbb');
    await act(async () => { releaseB(product('made-up-second-bbbbbb', 'Made-up Second')); });
    expect(await screen.findByRole('heading', { name: 'Made-up Second' })).toBeInTheDocument();
    expect(pathname).toBe('/p/made-up-second-bbbbbb');
  });

  it('stays on the address it was given when that is already the current slug', async () => {
    const getProduct = vi.spyOn(api, 'getPublicProduct').mockResolvedValue({
      slug: 'made-up-widget-abc123',
      display_name: 'Made-up Widget',
      normalized_url: 'shop.example/products/widget',
      product_url: null,
      lowest_current_price: 10,
      lowest_ever_price: 9,
      sample_count: 2,
      first_observed: '2026-01-01',
      price_history: [],
    });
    renderAt('/p/made-up-widget-abc123');
    expect(await screen.findByRole('heading', { name: 'Made-up Widget' })).toBeInTheDocument();
    expect(getProduct).toHaveBeenCalledTimes(1);
  });

  it('renders the "Product not found" state on 404', async () => {
    vi.spyOn(api, 'getPublicProduct').mockRejectedValue(new Error('NOT_FOUND'));
    renderAt('/p/missing-slug-xxxxxx');
    expect(await screen.findByText(/Product not found/i)).toBeInTheDocument();
  });

  it('sets document.title to "<name> Price History — Price Tracker"', async () => {
    vi.spyOn(api, 'getPublicProduct').mockResolvedValue({
      slug: 'gadget-aaaaaa',
      display_name: 'Gadget',
      normalized_url: 'amazon.com/dp/G',
      product_url: null,
      lowest_current_price: 10,
      lowest_ever_price: 5,
      sample_count: 1,
      first_observed: '2026-01-01',
      price_history: [],
    });
    renderAt('/p/gadget-aaaaaa');
    // Wait until the content has rendered so the title-setting effect has run.
    expect(await screen.findByRole('heading', { name: 'Gadget' })).toBeInTheDocument();
    await waitFor(() => {
      expect(document.title).toBe('Gadget Price History — Price Tracker');
    });
    const ogTitle = document.querySelector('meta[property="og:title"]');
    expect(ogTitle?.getAttribute('content')).toBe('Gadget Price History — Price Tracker');
    const desc = document.querySelector('meta[name="description"]');
    expect(desc?.getAttribute('content')).toMatch(/Gadget/);
  });
});
