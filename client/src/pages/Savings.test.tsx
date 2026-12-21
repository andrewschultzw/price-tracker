import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Savings from './Savings';
import * as api from '../api';

vi.mock('../api');

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('Savings public page', () => {
  it('renders the hero number from the public endpoint', async () => {
    vi.mocked(api.getPublicSavings).mockResolvedValue({
      total_saved: 1247.83,
      purchase_count: 23,
      since: '2026-04-01T00:00:00Z',
      monthly: [
        { month: '2026-04', saved: 200 },
        { month: '2026-05', saved: 1047.83 },
      ],
    });
    render(<MemoryRouter><Savings /></MemoryRouter>);
    await waitFor(() => screen.getByText(/\$1,247\.83/));
    expect(screen.getByText(/23 purchases/i)).toBeInTheDocument();
  });

  it('a figure per currency, never added together (loading, then loaded)', async () => {
    vi.mocked(api.getPublicSavings).mockResolvedValue({
      total_saved: 1247.83,
      purchase_count: 5,
      since: '2026-04-01T00:00:00Z',
      monthly: [{ month: '2026-04', saved: 1247.83 }],
      totals: [{ currency: 'USD', saved: 1247.83 }, { currency: 'GBP', saved: 40 }],
      monthly_by_currency: {
        USD: [{ month: '2026-04', saved: 1247.83 }],
        GBP: [{ month: '2026-05', saved: 40 }],
      },
    });
    render(<MemoryRouter><Savings /></MemoryRouter>);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(await screen.findByText('$1,247.83 + £40.00')).toBeInTheDocument();
    expect(screen.queryByText(/\$1,287/)).toBeNull();
  });

  it('pounds only: no dollar figure at all', async () => {
    vi.mocked(api.getPublicSavings).mockResolvedValue({
      total_saved: 0,
      purchase_count: 1,
      since: '2026-04-01T00:00:00Z',
      monthly: [],
      totals: [{ currency: 'GBP', saved: 1200 }],
      monthly_by_currency: { GBP: [{ month: '2026-04', saved: 1200 }] },
    });
    render(<MemoryRouter><Savings /></MemoryRouter>);
    expect(await screen.findByText('£1,200.00')).toBeInTheDocument();
    expect(screen.queryByText(/\$/)).toBeNull();
  });

  it('renders gracefully when no purchases exist', async () => {
    vi.mocked(api.getPublicSavings).mockResolvedValue({
      total_saved: 0,
      purchase_count: 0,
      since: null,
      monthly: [],
    });
    render(<MemoryRouter><Savings /></MemoryRouter>);
    await waitFor(() => screen.getByText(/no purchases yet/i));
  });
});
