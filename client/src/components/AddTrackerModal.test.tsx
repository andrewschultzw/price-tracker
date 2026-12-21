import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import * as api from '../api';
import { AddTrackerModal } from './AddTrackerModal';
import type { Tracker } from '../types';

vi.mock('../api');

const tracker = (id: number, name: string) => ({ id, name, last_price: 10 } as unknown as Tracker);

beforeEach(() => {
  vi.clearAllMocks();
});

function renderModal(excludeIds = new Set<number>()) {
  return render(
    <AddTrackerModal projectId={1} excludeIds={excludeIds} onClose={() => {}} onAdded={() => {}} />,
  );
}

describe('AddTrackerModal', () => {
  it('lists the user\'s trackers (through the shared API client), leaving out ones already in the project', async () => {
    vi.mocked(api.getTrackers).mockResolvedValue([tracker(1, 'Made-up Kettle'), tracker(2, 'Made-up Lamp')]);
    renderModal(new Set([2]));
    expect(await screen.findByText('Made-up Kettle')).toBeInTheDocument();
    expect(screen.queryByText('Made-up Lamp')).toBeNull();
    expect(api.getTrackers).toHaveBeenCalledTimes(1);
  });

  it("shows each tracker's price in its store's currency", async () => {
    vi.mocked(api.getTrackers).mockResolvedValue([
      { id: 1, name: 'Made-up Kettle', last_price: 24.5, url: 'https://amzn.eu/d/madeUp1', normalized_url: 'amazon.co.uk/dp/b0madeup01' },
      { id: 2, name: 'Made-up Lamp', last_price: 30, url: 'https://shop.example/lamp', normalized_url: null },
    ] as unknown as Tracker[]);
    renderModal();
    expect(await screen.findByText('£24.50')).toBeInTheDocument();
    expect(screen.getByText('$30.00')).toBeInTheDocument();
  });

  it('shows the error when the list fails to load', async () => {
    vi.mocked(api.getTrackers).mockRejectedValue(new Error('Request failed: 500'));
    renderModal();
    expect(await screen.findByText(/Request failed: 500/)).toBeInTheDocument();
  });
});
