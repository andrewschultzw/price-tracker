import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { PausedStoresCard } from './PausedStoresCard';
import * as api from '../api';

// All values are made up.
const UNTIL = '2026-12-16T14:29:49.000Z';
const PAUSED = { paused_hosts: [{ host: 'store.example', until: UNTIL, deny_step: 1 }] };

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

const resumeButton = () => screen.getByRole('button', { name: 'Resume now: store.example' });

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('PausedStoresCard', () => {
  it('shows nothing while loading or when no store is paused', async () => {
    const d = deferred<{ paused_hosts: api.PausedStore[] }>();
    vi.spyOn(api, 'getPausedStores').mockReturnValue(d.promise);
    const { container } = render(<PausedStoresCard />);
    expect(container).toBeEmptyDOMElement();
    await act(async () => d.resolve({ paused_hosts: [] }));
    expect(container).toBeEmptyDOMElement();
  });

  it('lists a paused store with its pause length, and resumes it', async () => {
    const get = vi.spyOn(api, 'getPausedStores')
      .mockResolvedValueOnce(PAUSED)
      .mockResolvedValueOnce({ paused_hosts: [] });
    const r = deferred<{ ok: true }>();
    const resume = vi.spyOn(api, 'resumePausedStore').mockReturnValue(r.promise);
    render(<PausedStoresCard />);

    expect(await screen.findByText('store.example')).toBeInTheDocument();
    expect(screen.getByText(/turned the patient browser away.*a 1-day pause/)).toBeInTheDocument();

    fireEvent.click(resumeButton());
    expect(resume).toHaveBeenCalledWith('store.example');
    // In flight: busy, and no second click.
    expect(resumeButton()).toBeDisabled();
    expect(resumeButton()).toHaveTextContent('Resuming…');

    await act(async () => r.resolve({ ok: true }));
    await waitFor(() => expect(screen.queryByText('store.example')).toBeNull());
    expect(get).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('says so when resuming fails, and reloads the list', async () => {
    const get = vi.spyOn(api, 'getPausedStores').mockResolvedValue({ paused_hosts: [{ host: 'store.example', until: UNTIL, deny_step: 2 }] });
    vi.spyOn(api, 'resumePausedStore').mockRejectedValue(new Error('That store is not paused'));
    render(<PausedStoresCard />);
    expect(await screen.findByText(/a 3-day pause/)).toBeInTheDocument();
    fireEvent.click(resumeButton());
    expect(await screen.findByRole('alert')).toHaveTextContent('That store is not paused');
    expect(get).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(resumeButton()).toBeEnabled());
  });

  it('keeps the list when only the reload after a resume fails', async () => {
    vi.spyOn(api, 'getPausedStores')
      .mockResolvedValueOnce(PAUSED)
      .mockRejectedValueOnce(new Error('Server error'));
    vi.spyOn(api, 'resumePausedStore').mockResolvedValue({ ok: true });
    render(<PausedStoresCard />);
    fireEvent.click(await screen.findByRole('button', { name: 'Resume now: store.example' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Couldn't load/);
    expect(screen.getByText('store.example')).toBeInTheDocument();
  });

  it('says so when the list cannot be loaded', async () => {
    vi.spyOn(api, 'getPausedStores').mockRejectedValue(new Error('Server error'));
    render(<PausedStoresCard />);
    expect(await screen.findByRole('alert')).toHaveTextContent(/patient browser/i);
  });
});
