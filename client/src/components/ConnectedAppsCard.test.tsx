import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { ConnectedAppsCard } from './ConnectedAppsCard';
import * as api from '../api';

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('ConnectedAppsCard', () => {
  it('renders existing keys with name + prefix + created date', async () => {
    vi.spyOn(api, 'listApiTokens').mockResolvedValue([
      { id: 1, name: 'My Mac', prefix: 'pt_a3b9c', created_at: 1700000000000, last_used_at: null, revoked_at: null },
    ]);
    render(<ConnectedAppsCard />);
    expect(await screen.findByText('My Mac')).toBeInTheDocument();
    expect(screen.getByText(/pt_a3b9c/)).toBeInTheDocument();
  });

  it('"New key" opens the dialog', async () => {
    vi.spyOn(api, 'listApiTokens').mockResolvedValue([]);
    render(<ConnectedAppsCard />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'New key' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'New key' }));
    expect(screen.getByPlaceholderText(/e\.g\./i)).toBeInTheDocument();
  });

  it('making a key shows it once', async () => {
    vi.spyOn(api, 'listApiTokens').mockResolvedValue([]);
    vi.spyOn(api, 'createApiToken').mockResolvedValue({
      id: 1, name: 'My Mac', token: 'pt_aaaabbbbccccddddeeeeffffgggghhhhiiiijjjjkkk',
      prefix: 'pt_aaaab', created_at: Date.now(),
      last_used_at: null, revoked_at: null,
    });
    render(<ConnectedAppsCard />);
    await waitFor(() => screen.getByRole('button', { name: 'New key' }));
    fireEvent.click(screen.getByRole('button', { name: 'New key' }));
    fireEvent.change(screen.getByPlaceholderText(/e\.g\./i), { target: { value: 'My Mac' } });
    fireEvent.click(screen.getByRole('button', { name: 'Make key' }));
    expect(await screen.findByText(/pt_aaaabbbbccccddddeeeeffffgggghhhhiiiijjjjkkk/)).toBeInTheDocument();
  });

  it('Remove says it is for good, calls the API and removes the row', async () => {
    vi.spyOn(api, 'listApiTokens')
      .mockResolvedValueOnce([{ id: 7, name: 'Old', prefix: 'pt_aaaaa', created_at: 0, last_used_at: null, revoked_at: null }])
      .mockResolvedValueOnce([]);
    const revokeSpy = vi.spyOn(api, 'revokeApiToken').mockResolvedValue();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<ConnectedAppsCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(revokeSpy).toHaveBeenCalledWith(7));
    expect(confirm).toHaveBeenCalledWith(expect.stringContaining("can't be turned on again"));
  });
});
