import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import Category from './Category';
import * as api from '../api';
import type { Tracker } from '../types';

vi.mock('../api');

const item = (id: number, name: string, host = 'shop.example') => ({
  id, name, url: `https://${host}/${id}`, normalized_url: null, threshold_price: null, check_interval_minutes: 60, css_selector: null,
  last_price: 40, last_checked_at: '2026-01-02 14:00:00', last_error: null, consecutive_failures: 0, status: 'active',
  created_at: '2026-01-01 00:00:00', updated_at: '2026-01-02 14:00:00',
}) as Tracker;
const KETTLE = item(1, 'Made-up kettle');
const LAMP = item(2, 'Made-up lamp');
const ELSEWHERE = item(3, 'Made-up fan', 'other.example');

beforeEach(() => {
  vi.restoreAllMocks();
  vi.mocked(api.getTrackers).mockReset().mockResolvedValue([KETTLE, LAMP, ELSEWHERE]);
  vi.mocked(api.getTrackerStats).mockResolvedValue({});
  vi.mocked(api.getSettings).mockResolvedValue({ ntfy_url: 'https://ntfy.example/made-up' });
  vi.mocked(api.deleteTracker).mockReset().mockResolvedValue(undefined);
  vi.spyOn(window, 'confirm').mockReturnValue(true);
});

async function show() {
  render(
    <MemoryRouter initialEntries={['/category/shop.example']}>
      <Routes><Route path="/category/:domain" element={<Category />} /></Routes>
    </MemoryRouter>,
  );
  await screen.findByText('Made-up kettle');
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name: `Delete ${name}` }));

describe('deleting an item on a store page', () => {
  it('takes its card away and corrects the count', async () => {
    await show();
    expect(screen.getByText('2 items')).toBeInTheDocument();
    vi.mocked(api.getTrackers).mockResolvedValue([LAMP, ELSEWHERE]);
    press('Made-up kettle');
    await waitFor(() => expect(screen.queryByText('Made-up kettle')).toBeNull());
    expect(screen.getByText('1 item')).toBeInTheDocument();
    expect(screen.getByText('Made-up lamp')).toBeInTheDocument();
  });

  it('after the last one it says so, with the way back; a bought item, not listed here, is not counted', async () => {
    const bought = { ...LAMP, status: 'purchased' as const };
    vi.mocked(api.getTrackers).mockResolvedValueOnce([KETTLE, bought, ELSEWHERE]).mockResolvedValue([bought, ELSEWHERE]);
    await show();
    expect(screen.getByText('1 item')).toBeInTheDocument();
    press('Made-up kettle');
    expect(await screen.findByText('No items from this store.')).toBeInTheDocument();
    expect(screen.getByText('0 items')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to Dashboard' })).toHaveAttribute('href', '/');
  });

  it("is gone even if the next list fails, and an older list doesn't bring it back", async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await show();
    let late: (list: Tracker[]) => void = () => {};
    vi.mocked(api.checkTracker).mockResolvedValue({ ...LAMP, store_checks: {} });
    vi.mocked(api.getTrackers).mockReturnValueOnce(new Promise(r => { late = r; }));
    fireEvent.click(screen.getAllByTitle('Check now')[1]);
    await waitFor(() => expect(api.getTrackers).toHaveBeenCalledTimes(2));
    vi.mocked(api.getTrackers).mockRejectedValue(new Error('made-up failure'));
    press('Made-up kettle');
    expect(await screen.findByText(/made-up failure/)).toBeInTheDocument();
    await act(async () => { late([KETTLE, LAMP]); });
    expect(screen.queryByText('Made-up kettle')).toBeNull();
    expect(screen.getByText('1 item')).toBeInTheDocument();
  });

  it('an older list that fails late says nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await show();
    let fail: (err: Error) => void = () => {};
    vi.mocked(api.checkTracker).mockResolvedValue({ ...LAMP, store_checks: {} });
    vi.mocked(api.getTrackers).mockReturnValueOnce(new Promise((_, r) => { fail = r; }));
    fireEvent.click(screen.getAllByTitle('Check now')[1]);
    await waitFor(() => expect(api.getTrackers).toHaveBeenCalledTimes(2));
    vi.mocked(api.getTrackers).mockResolvedValue([LAMP, ELSEWHERE]);
    press('Made-up kettle');
    await waitFor(() => expect(api.getTrackers).toHaveBeenCalledTimes(3));
    await act(async () => { fail(new Error('made-up failure')); });
    expect(screen.queryByText(/made-up failure/)).toBeNull();
    expect(screen.getByText('1 item')).toBeInTheDocument();
  });
});
