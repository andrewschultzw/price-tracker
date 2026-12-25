import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Buy from './Buy';

// The real api module (Buy.test.tsx mocks it): only fetch is faked.
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

const armed = {
  intent: {
    status: 'armed',
    asin: 'B000000000',
    price_at_arm: 49.99,
    threshold_at_arm: 55,
    quantity: 1,
    expires_at: '2026-06-01T00:00:00Z',
  },
  tracker: { id: 7, name: 'Made-up Widget' },
  buyUrl: null,
};

let paths: string[];

beforeEach(() => {
  paths = [];
  let renewed = false;
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const path = String(url);
    paths.push(path);
    if (path === '/api/auth/refresh') { renewed = true; return json(200, { success: true }); }
    if (!renewed) return json(401, { error: 'Invalid or expired token' });
    return json(200, armed);
  }));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Buy page with an expired access token', () => {
  // Opened from a notification: the page's own load is the first call, so it
  // is the one that meets the expired token.
  it('renews the session and shows the purchase instead of an error', async () => {
    render(
      <MemoryRouter initialEntries={['/buy/made-up-token']}>
        <Routes>
          <Route path="/buy/:token" element={<Buy />} />
        </Routes>
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: /next: open it on amazon/i })).toBeInTheDocument();
    expect(screen.queryByText(/error/i)).toBeNull();
    expect(paths).toEqual(['/api/buy/made-up-token', '/api/auth/refresh', '/api/buy/made-up-token']);
  });
});
