import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router-dom';
import CommunityDeals from './CommunityDeals';
import * as api from '../api';

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/deals" element={<CommunityDeals />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.restoreAllMocks();
  document.querySelectorAll(
    'meta[name="description"], meta[property="og:title"], meta[property="og:type"], meta[property="og:description"]',
  ).forEach(el => el.remove());
  document.title = '';
});

describe('CommunityDeals', () => {
  it('renders the empty state when the API returns no entries', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    expect(await screen.findByText(/No deals yet/i)).toBeInTheDocument();
  });

  it('renders deal cards when the API returns entries', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [
        {
          slug: 'samsung-990-pro-4tb-a3b9c2',
          display_name: 'Samsung 990 Pro 4TB',
          current_price: 279,
          threshold_price: 340,
          drop_pct: 0.18,
          hours_ago: 2,
          normalized_url: 'amazon.com/dp/B0CKGVDJL2',
        },
        {
          slug: 'gadget-xxxxxx',
          display_name: 'Gadget',
          current_price: 10,
          threshold_price: 20,
          drop_pct: 0.5,
          hours_ago: 0,
          normalized_url: 'amazon.com/dp/G',
        },
      ],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    expect(await screen.findByRole('heading', { name: 'Samsung 990 Pro 4TB' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Gadget' })).toBeInTheDocument();
    expect(screen.getByText('$279.00')).toBeInTheDocument();
    expect(screen.getByText('$10.00')).toBeInTheDocument();
  });

  it('renders the drop percentage and hours-ago text on each card', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [
        {
          slug: 'sample-aaaaaa',
          display_name: 'Sample',
          current_price: 80,
          threshold_price: 100,
          drop_pct: 0.2,
          hours_ago: 3,
          normalized_url: 'amazon.com/dp/S',
        },
      ],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    expect(await screen.findByText(/20% below threshold/)).toBeInTheDocument();
    expect(screen.getByText(/3h ago/)).toBeInTheDocument();
  });

  it('never lists a price above its threshold (no negative "below"), and says "At threshold" at it', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [
        {
          slug: 'made-up-rod-cccccc',
          display_name: 'Made-up Rod',
          current_price: 131,
          threshold_price: 100,
          drop_pct: -0.31,
          hours_ago: 2,
          normalized_url: 'shop.example/products/made-up-rod',
        },
        {
          slug: 'made-up-reel-dddddd',
          display_name: 'Made-up Reel',
          current_price: 100,
          threshold_price: 100,
          drop_pct: 0,
          hours_ago: 1,
          normalized_url: 'shop.example/products/made-up-reel',
        },
      ],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    expect(await screen.findByRole('heading', { name: 'Made-up Reel' })).toBeInTheDocument();
    expect(screen.getByText('At threshold')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Made-up Rod' })).toBeNull();
    expect(screen.queryByText(/-\d+% below/)).toBeNull();
  });

  it('leaves out an entry whose drop is missing or not a number', async () => {
    const base = { current_price: 90, threshold_price: 100, hours_ago: 1 };
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [
        // JSON turns a NaN into null, so null is what a bad row looks like on the wire.
        { ...base, slug: 'made-up-null-eeeeee', display_name: 'Made-up Null', drop_pct: null as unknown as number, normalized_url: 'shop.example/products/null' },
        { ...base, slug: 'made-up-nan-ffffff', display_name: 'Made-up NaN', drop_pct: Number.NaN, normalized_url: 'shop.example/products/nan' },
        { ...base, slug: 'made-up-good-aaaaaa', display_name: 'Made-up Good', drop_pct: 0.1, normalized_url: 'shop.example/products/good' },
      ],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    expect(await screen.findByRole('heading', { name: 'Made-up Good' })).toBeInTheDocument();
    expect(screen.getByText('10% below threshold')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Made-up Null' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Made-up NaN' })).toBeNull();
    expect(screen.queryByText(/NaN/)).toBeNull();
  });

  it('shows the empty state when no entry is at or below its threshold', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [
        {
          slug: 'made-up-rod-cccccc',
          display_name: 'Made-up Rod',
          current_price: 131,
          threshold_price: 100,
          drop_pct: -0.31,
          hours_ago: 2,
          normalized_url: 'shop.example/products/made-up-rod',
        },
      ],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    expect(await screen.findByText(/No deals yet/i)).toBeInTheDocument();
  });

  it('renders cards as links pointing to /p/<slug>', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [
        {
          slug: 'linked-bbbbbb',
          display_name: 'Linked Product',
          current_price: 50,
          threshold_price: 100,
          drop_pct: 0.5,
          hours_ago: 1,
          normalized_url: 'amazon.com/dp/L',
        },
      ],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    const heading = await screen.findByRole('heading', { name: 'Linked Product' });
    // Walk up to the enclosing <a> — DealCard wraps the whole card in a Link.
    const link = heading.closest('a');
    expect(link).not.toBeNull();
    expect(link!.getAttribute('href')).toBe('/p/linked-bbbbbb');
  });

  it('sets the document.title and og:* meta', async () => {
    vi.spyOn(api, 'getCommunityDeals').mockResolvedValue({
      entries: [],
      generated_at: '2026-05-06T12:00:00.000Z',
    });
    renderAt('/deals');
    await waitFor(() => {
      expect(document.title).toBe('Community Deals — Price Tracker');
    });
    const ogTitle = document.querySelector('meta[property="og:title"]');
    expect(ogTitle?.getAttribute('content')).toBe('Community Deals — Price Tracker');
    const desc = document.querySelector('meta[name="description"]');
    expect(desc?.getAttribute('content')).toMatch(/community/i);
  });
});
