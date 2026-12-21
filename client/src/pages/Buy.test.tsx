import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import Buy from './Buy';
import * as api from '../api';

vi.mock('../api');

beforeEach(() => {
  vi.restoreAllMocks();
  // The module mock's call counts too: tests below count calls.
  vi.clearAllMocks();
});

/** Render the Buy page with a given token in the URL */
function renderBuy(token = 'tok') {
  return render(
    <MemoryRouter initialEntries={[`/buy/${token}`]}>
      <Routes>
        <Route path="/buy/:token" element={<Buy />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('Buy confirmation page', () => {
  it("shows the price and limit in the buy link's store's currency", async () => {
    vi.mocked(api.getBuyIntent).mockResolvedValue({
      intent: {
        status: 'approved', asin: 'B0MADEUP01', price_at_arm: 49.99, threshold_at_arm: 55,
        quantity: 1, expires_at: '2026-06-01T00:00:00Z',
      },
      tracker: { id: 7, name: 'Made-up Widget' },
      buyUrl: 'https://www.amazon.co.uk/dp/B0MADEUP01',
    });
    renderBuy();
    expect(await screen.findByText('£49.99')).toBeInTheDocument();
    expect(screen.getByText(/Your limit: £55\.00/)).toBeInTheDocument();
  });

  it('renders price and Approve button for an armed intent', async () => {
    vi.mocked(api.getBuyIntent).mockResolvedValue({
      intent: {
        status: 'armed',
        asin: 'B001234',
        price_at_arm: 49.99,
        threshold_at_arm: 55.00,
        quantity: 1,
        expires_at: '2026-06-01T00:00:00Z',
      },
      tracker: { id: 7, name: 'Widget Pro' },
      buyUrl: null,
    });

    renderBuy();

    // Wait for the async load
    const approveBtn = await screen.findByRole('button', { name: /approve/i });
    expect(approveBtn).toBeInTheDocument();
    expect(await screen.findByText(/\$49\.99/)).toBeInTheDocument();
    // Closed-state message must NOT be present
    expect(screen.queryByText(/this purchase is closed/i)).toBeNull();
  });

  it('renders "closed" message for a terminal (purchased) intent', async () => {
    vi.mocked(api.getBuyIntent).mockResolvedValue({
      intent: {
        status: 'purchased',
        asin: 'B001234',
        price_at_arm: 49.99,
        threshold_at_arm: 55.00,
        quantity: 1,
        expires_at: '2026-06-01T00:00:00Z',
      },
      tracker: { id: 7, name: 'Widget Pro' },
      buyUrl: null,
    });

    renderBuy();

    expect(await screen.findByText(/this purchase is closed/i)).toBeInTheDocument();
    // No approve/resolve buttons for a terminal state
    expect(screen.queryByRole('button', { name: /approve/i })).toBeNull();
    expect(screen.queryByRole('button', { name: /yes, bought it/i })).toBeNull();
  });

  const armed = {
    intent: {
      status: 'armed' as const,
      asin: 'B001234',
      price_at_arm: 49.99,
      threshold_at_arm: 55.00,
      quantity: 1,
      expires_at: '2026-06-01T00:00:00Z',
    },
    tracker: { id: 7, name: 'Widget Pro' },
    buyUrl: null,
  };

  const approvedView = (buyUrl: string | null = 'https://www.amazon.com/dp/B001234', quantity = 1) => ({
    ...armed,
    intent: { ...armed.intent, status: 'approved' as const, quantity },
    buyUrl,
  });
  const httpError = (status: number) => Object.assign(new Error(`failed: ${status}`), { status });
  const priceField = () => screen.getByLabelText(/price you paid/i) as HTMLInputElement;

  it("a late reply for the token before never lands on the next token's page, nor is its price sent with that token", async () => {
    let finishA!: () => void;
    const viewA = { ...approvedView(), intent: { ...approvedView().intent, price_at_arm: 10 }, tracker: { id: 8, name: 'Made-up Gadget A' } };
    vi.mocked(api.getBuyIntent).mockImplementation(token => token === 'tok-a'
      ? new Promise(resolve => { finishA = () => resolve(viewA); })
      : Promise.resolve(approvedView()));
    vi.mocked(api.resolveBuyIntent).mockResolvedValue();
    let go!: (to: string) => void;
    function Navigator() {
      go = useNavigate();
      return null;
    }
    render(
      <MemoryRouter initialEntries={['/buy/tok-a']}>
        <Navigator />
        <Routes>
          <Route path="/buy/:token" element={<Buy />} />
        </Routes>
      </MemoryRouter>,
    );
    act(() => go('/buy/tok-b'));
    await screen.findByRole('button', { name: /yes, bought it/i });
    await act(async () => { finishA(); });

    expect(screen.getByText('🛒 Widget Pro')).toBeInTheDocument();
    expect(screen.queryByText(/made-up gadget a/i)).toBeNull();
    expect(priceField().value).toBe('49.99');
    fireEvent.click(screen.getByRole('button', { name: /yes, bought it/i }));
    await waitFor(() => expect(api.resolveBuyIntent).toHaveBeenCalledWith('tok-b', 'purchased', 49.99));
  });

  it('Approve opens nothing itself; the approved page offers a real store link (no opener, no referrer)', async () => {
    vi.mocked(api.getBuyIntent).mockResolvedValueOnce(armed).mockResolvedValueOnce(approvedView());
    vi.mocked(api.approveBuyIntent).mockResolvedValue({ buyUrl: 'https://www.amazon.com/dp/B001234' } as never);
    const open = vi.spyOn(window, 'open').mockReturnValue(null);

    renderBuy('secret-token-1');
    fireEvent.click(await screen.findByRole('button', { name: /approve/i }));

    const link = await screen.findByRole('link', { name: /open on amazon/i });
    expect(link.getAttribute('href')).toBe('https://www.amazon.com/dp/B001234');
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noopener noreferrer');
    expect(open).not.toHaveBeenCalled();
  });

  it('an approved page with a javascript: store link shows no link, says so, and keeps the token out of the log', async () => {
    vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView('javascript:alert(1)'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});

    renderBuy('secret-token-2');

    expect(await screen.findByText(/didn't look safe to open/i)).toBeInTheDocument();
    expect(screen.queryByRole('link')).toBeNull();
    expect(screen.queryByText(/open on amazon/i)).toBeNull();
    // Logged from an effect, which can run just after the text appears.
    await waitFor(() => expect(logged).toHaveBeenCalledWith('buy: refusing to link a non-http(s) buy URL', { trackerId: 7 }));
    expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-token-2');
  });

  describe('the price paid', () => {
    it('starts at the price it armed at, and "Yes, bought it" sends it', async () => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
      vi.mocked(api.resolveBuyIntent).mockResolvedValue();
      renderBuy('tok');
      await screen.findByRole('button', { name: /yes, bought it/i });
      expect(priceField().value).toBe('49.99');

      fireEvent.click(screen.getByRole('button', { name: /yes, bought it/i }));
      await waitFor(() => expect(api.resolveBuyIntent).toHaveBeenCalledWith('tok', 'purchased', 49.99));
    });

    it('sends an edited price, rounded to the cent', async () => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
      vi.mocked(api.resolveBuyIntent).mockResolvedValue();
      renderBuy('tok');
      await screen.findByRole('button', { name: /yes, bought it/i });
      fireEvent.change(priceField(), { target: { value: '52.499' } });
      fireEvent.click(screen.getByRole('button', { name: /yes, bought it/i }));
      await waitFor(() => expect(api.resolveBuyIntent).toHaveBeenCalledWith('tok', 'purchased', 52.5));
    });

    it('accepts 0 (a free item)', async () => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
      vi.mocked(api.resolveBuyIntent).mockResolvedValue();
      renderBuy('tok');
      await screen.findByRole('button', { name: /yes, bought it/i });
      fireEvent.change(priceField(), { target: { value: '0' } });
      fireEvent.click(screen.getByRole('button', { name: /yes, bought it/i }));
      await waitFor(() => expect(api.resolveBuyIntent).toHaveBeenCalledWith('tok', 'purchased', 0));
    });

    it.each([['empty', ''], ['negative', '-1'], ['too large', '1000001']])(
      'an %s price disables "Yes, bought it" with a hint; "No" still works and sends no price',
      async (_label, value) => {
        vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
        vi.mocked(api.resolveBuyIntent).mockResolvedValue();
        renderBuy('tok');
        await screen.findByRole('button', { name: /yes, bought it/i });
        fireEvent.change(priceField(), { target: { value } });

        expect((screen.getByRole('button', { name: /yes, bought it/i }) as HTMLButtonElement).disabled).toBe(true);
        expect(screen.getByText(/enter the price you paid/i)).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: /^no$/i }));
        await waitFor(() => expect(api.resolveBuyIntent).toHaveBeenCalledWith('tok', 'not_completed', undefined));
      },
    );

    it('a double click on "Yes, bought it" with an edited price sends one resolve, at that price', async () => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
      let finish!: () => void;
      vi.mocked(api.resolveBuyIntent).mockImplementation(() => new Promise<void>(r => { finish = r; }));
      renderBuy('tok');
      await screen.findByRole('button', { name: /yes, bought it/i });
      fireEvent.change(priceField(), { target: { value: '47.25' } });
      const yes = screen.getByRole('button', { name: /yes, bought it/i });
      // Both clicks before React re-renders (and disables the button), as a
      // fast double tap can land.
      act(() => {
        yes.click();
        yes.click();
      });
      finish();
      await waitFor(() => expect(api.getBuyIntent).toHaveBeenCalledTimes(2));
      expect(api.resolveBuyIntent).toHaveBeenCalledTimes(1);
      expect(api.resolveBuyIntent).toHaveBeenCalledWith('tok', 'purchased', 47.25);
    });
  });

  describe('a failed Approve or Resolve says so', () => {
    it.each([
      ['a rate-limited renewal (429)', () => httpError(429), /too many requests/i],
      ['no network', () => new TypeError('Failed to fetch'), /couldn't reach the server/i],
      ['a 500', () => httpError(500), /something went wrong/i],
    ])('Resolve, on %s: a message, the page kept, the token out of the log', async (_label, failure, message) => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
      vi.mocked(api.resolveBuyIntent).mockRejectedValue(failure());
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      renderBuy('secret-token-3');
      fireEvent.click(await screen.findByRole('button', { name: /yes, bought it/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(message);
      expect((screen.getByRole('button', { name: /yes, bought it/i }) as HTMLButtonElement).disabled).toBe(false);
      expect(api.getBuyIntent).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-token-3');
    });

    it('Approve, on a 429: a message, and Approve can be tried again', async () => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(armed);
      vi.mocked(api.approveBuyIntent).mockRejectedValue(httpError(429));
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      renderBuy('secret-token-4');
      fireEvent.click(await screen.findByRole('button', { name: /approve/i }));

      expect(await screen.findByRole('alert')).toHaveTextContent(/too many requests/i);
      expect((screen.getByRole('button', { name: /approve/i }) as HTMLButtonElement).disabled).toBe(false);
      expect(logged).toHaveBeenCalledWith('buy: approve failed', { trackerId: 7, status: 429 });
      expect(JSON.stringify(logged.mock.calls)).not.toContain('secret-token-4');
    });

    it('a 409 (it changed meanwhile) says so and shows where it stands now', async () => {
      vi.mocked(api.getBuyIntent)
        .mockResolvedValueOnce(approvedView())
        .mockResolvedValueOnce({ ...approvedView(), intent: { ...approvedView().intent, status: 'purchased' } });
      vi.mocked(api.resolveBuyIntent).mockRejectedValue(httpError(409));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      renderBuy('tok');
      fireEvent.click(await screen.findByRole('button', { name: /yes, bought it/i }));

      expect(await screen.findByText(/this purchase is closed \(purchased\)/i)).toBeInTheDocument();
      expect(screen.getByRole('alert')).toHaveTextContent(/changed meanwhile/i);
    });

    it('a 409 that leaves it approved keeps the edited price, and the next "Yes" sends it', async () => {
      vi.mocked(api.getBuyIntent).mockResolvedValue(approvedView());
      vi.mocked(api.resolveBuyIntent).mockRejectedValueOnce(httpError(409)).mockResolvedValueOnce();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      renderBuy('tok');
      await screen.findByRole('button', { name: /yes, bought it/i });
      fireEvent.change(priceField(), { target: { value: '30' } });
      fireEvent.click(screen.getByRole('button', { name: /yes, bought it/i }));

      await waitFor(() => expect(api.getBuyIntent).toHaveBeenCalledTimes(2));
      const yes = await screen.findByRole('button', { name: /yes, bought it/i });
      expect(priceField().value).toBe('30');
      fireEvent.click(yes);
      await waitFor(() => expect(api.resolveBuyIntent).toHaveBeenCalledTimes(2));
      expect(api.resolveBuyIntent).toHaveBeenLastCalledWith('tok', 'purchased', 30);
    });
  });

  it('renders not-found message when getBuyIntent throws NOT_FOUND', async () => {
    vi.mocked(api.getBuyIntent).mockRejectedValue(new Error('NOT_FOUND'));

    renderBuy();

    expect(await screen.findByText(/this purchase link isn't valid anymore/i)).toBeInTheDocument();
  });
});
