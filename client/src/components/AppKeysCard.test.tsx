import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { AppKeysCard } from './AppKeysCard';
import * as api from '../api';

// Made-up keys only.
const DAY = 86_400_000;
const iso = (days: number) => new Date(Date.now() + days * DAY).toISOString();
const KEY: api.AppKeySummary = { id: 4, name: 'Shopping list', prefix: 'ptak_abcd', created_at: iso(-5), expires_at: iso(360), last_used_at: null, revoked_at: null };
const make = (name: string) => {
  fireEvent.change(screen.getByLabelText('Name of the other app'), { target: { value: name } });
  fireEvent.click(screen.getByRole('button', { name: 'Make app key' }));
};

beforeEach(() => {
  vi.restoreAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

describe('AppKeysCard', () => {
  it('says what a key can do, and shows each key with its use and its end; only a working one can be removed', async () => {
    vi.spyOn(api, 'listAppKeys').mockResolvedValue([
      { ...KEY, last_used_at: iso(-1) }, { ...KEY, id: 3, name: 'Never', last_used_at: null },
      { ...KEY, id: 2, name: 'Old', expires_at: iso(-1) }, { ...KEY, id: 1, name: 'Gone', revoked_at: iso(-1) },
    ]);
    render(<AppKeysCard />);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(await screen.findByText('Shopping list')).toBeInTheDocument();
    expect(screen.getByText(/can only see and undo the items it added/)).toBeInTheDocument();
    const row = (name: string) => screen.getByText(name).closest('li')!;
    expect(row('Shopping list')).toHaveTextContent(/last used .*works until/);
    expect(row('Never')).toHaveTextContent('never used');
    expect(row('Old')).toHaveTextContent(/ended/);
    expect(row('Gone')).toHaveTextContent('removed');
    expect(screen.getAllByRole('button', { name: /^Remove / }).map(b => b.getAttribute('aria-label'))).toEqual(['Remove Shopping list', 'Remove Never']);
    expect(within(row('Old')).queryByRole('button')).toBeNull();
  });

  it('shows a new key once, copies it, and forgets it with Done', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.spyOn(api, 'listAppKeys').mockResolvedValueOnce([]).mockResolvedValue([KEY]);
    const create = vi.spyOn(api, 'createAppKey').mockResolvedValue({ ...KEY, key: 'ptak_made-up' });
    render(<AppKeysCard />);
    await screen.findByText('No app keys yet.');
    make('  Shopping list ');
    expect(await screen.findByText('ptak_made-up')).toBeInTheDocument();
    expect(create).toHaveBeenCalledWith('Shopping list');
    expect(await screen.findByText('Shopping list')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Copy' }));
    expect(await screen.findByText('Copied.')).toBeInTheDocument();
    expect(writeText).toHaveBeenCalledWith('ptak_made-up');
    // Another one can't take its place on screen before that.
    make('One more');
    fireEvent.submit(screen.getByRole('button', { name: 'Make app key' }).closest('form')!);
    expect(screen.getByRole('button', { name: 'Make app key' })).toBeDisabled();
    expect(create).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(screen.queryByText('ptak_made-up')).toBeNull();
    expect(screen.getByLabelText('Name of the other app')).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Make app key' })).toBeEnabled();
  });

  it('never says it copied a key when it did not', async () => {
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    vi.spyOn(api, 'listAppKeys').mockResolvedValue([]);
    vi.spyOn(api, 'createAppKey').mockResolvedValue({ ...KEY, key: 'ptak_made-up' });
    render(<AppKeysCard />);
    make('Shopping list');
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    expect(await screen.findByText(/Couldn't copy it/)).toBeInTheDocument();
    expect(screen.queryByText('Copied.')).toBeNull();
  });

  it('says why none was made, keeps the name, and shows the keys there are now', async () => {
    vi.spyOn(api, 'listAppKeys').mockResolvedValueOnce([]).mockResolvedValue([KEY]);
    vi.spyOn(api, 'createAppKey').mockRejectedValue(new Error('You can have 3 app keys. Remove one first.'));
    render(<AppKeysCard />);
    await screen.findByText('No app keys yet.');
    make('One more');
    expect(await screen.findByRole('alert')).toHaveTextContent('You can have 3 app keys. Remove one first.');
    expect(screen.getByLabelText('Name of the other app')).toHaveValue('One more');
    expect(await screen.findByText('Shopping list')).toBeInTheDocument();
  });

  it('Remove says what stays and what ends, and does nothing without a yes', async () => {
    // The list can't be loaded again after it.
    vi.spyOn(api, 'listAppKeys').mockResolvedValueOnce([KEY]).mockRejectedValue(new Error('down'));
    const revoke = vi.spyOn(api, 'revokeAppKey').mockResolvedValue();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    render(<AppKeysCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Shopping list' }));
    expect(revoke).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/can't undo the ones it added\. Those items stay\. .*can't be turned on again/));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Shopping list' }));
    await waitFor(() => expect(revoke).toHaveBeenCalledWith(4));
    expect(await screen.findByText('removed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Shopping list' })).toBeNull();
    expect(screen.getByRole('heading', { name: 'App keys' })).toHaveFocus();
  });
});
