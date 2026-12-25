import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Wishlist from './Wishlist';
import * as api from '../api';
import { SessionExpiredError } from '../lib/error-text';

// The owner's wishlist page. Made-up items and links only.
const LINK = 'https://app.example/wishlist/wl_old';
const item = (id: number, name: string, over: Partial<api.OwnerWishlistItem> = {}) => ({
  id, name, url: `https://shop.example/${id}`, normalized_url: null, last_price: 30, price_gap: null, price_condition: 'new',
  out_of_stock: false, ...over,
}) as api.OwnerWishlistItem;

const writeText = vi.fn();
beforeEach(() => {
  vi.restoreAllMocks();
  writeText.mockReset().mockResolvedValue(undefined);
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
  vi.spyOn(api, 'getWishlistShareToken').mockResolvedValue({ token: 'wl_old', share_url: LINK });
});

async function show(items: api.OwnerWishlistItem[] = [], guest_name = '') {
  vi.spyOn(api, 'getMyWishlist').mockResolvedValue({ items, count: items.length, guest_name });
  render(<MemoryRouter><Wishlist /></MemoryRouter>);
  await screen.findByLabelText('Your link');
}

describe('the link', () => {
  it('is copied, and the page says so', async () => {
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByText('Copied.')).toBeInTheDocument();
    expect(screen.getByText('Copied.')).toHaveAttribute('role', 'status');
    expect(writeText).toHaveBeenCalledWith(LINK);
  });

  it("can't be copied while a new one is being made, and \"Copied.\" was about the old one", async () => {
    let made!: (v: { token: string; share_url: string }) => void;
    vi.spyOn(api, 'rotateWishlistShareTokenApi').mockReturnValue(new Promise(r => { made = r; }));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    await screen.findByText('Copied.');
    fireEvent.click(screen.getByRole('button', { name: 'Make a new link' }));
    expect(screen.queryByText('Copied.')).toBeNull();
    expect(screen.getByRole('button', { name: 'Copy link' })).toBeDisabled();
    made({ token: 'wl_new', share_url: 'https://app.example/wishlist/wl_new' });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Copy link' })).toBeEnabled());
  });

  it.each([
    ['refuses', () => writeText.mockRejectedValue(new Error('denied'))],
    ["isn't there", () => Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true })],
  ])('a clipboard that %s: says it failed, never that it is copied, and selects the link', async (_how, breakIt) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    breakIt();
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Copy link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't copy the link.");
    expect(screen.queryByText('Copied.')).toBeNull();
    const field = screen.getByLabelText('Your link') as HTMLInputElement;
    expect([field.selectionStart, field.selectionEnd]).toEqual([0, LINK.length]);
  });

  it('a new one is made only after a yes, and then it is the one shown', async () => {
    const rotate = vi.spyOn(api, 'rotateWishlistShareTokenApi')
      .mockResolvedValue({ token: 'wl_new', share_url: 'https://app.example/wishlist/wl_new' });
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    await show();
    expect(screen.getByText('The old link stops working.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Make a new link' }));
    expect(rotate).not.toHaveBeenCalled();
    ask.mockReturnValue(true);
    fireEvent.click(screen.getByRole('button', { name: 'Make a new link' }));
    expect(await screen.findByDisplayValue('https://app.example/wishlist/wl_new')).toBeInTheDocument();
  });

  it('stays the same, with the reason, when a new one could not be made', async () => {
    vi.spyOn(api, 'rotateWishlistShareTokenApi').mockRejectedValue(new Error('Made-up outage.'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await show();
    fireEvent.click(screen.getByRole('button', { name: 'Make a new link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't make a new link. Made-up outage.");
    expect(screen.getByDisplayValue(LINK)).toBeInTheDocument();
  });

  it('a new one whose reply was lost is shown all the same; when even that is unknown, the page says so', async () => {
    vi.spyOn(api, 'rotateWishlistShareTokenApi').mockRejectedValue(new Error('Made-up outage.'));
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    await show();
    vi.mocked(api.getWishlistShareToken).mockResolvedValueOnce({ token: 'wl_new', share_url: 'https://app.example/wishlist/wl_new' })
      .mockRejectedValue(new Error('Made-up outage.'));
    fireEvent.click(screen.getByRole('button', { name: 'Make a new link' }));
    expect(await screen.findByDisplayValue('https://app.example/wishlist/wl_new')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Make a new link' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Make a new link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Your link may have changed. Reload the page before you share it.');
  });
});

describe('the items', () => {
  it('each with its price, or why there is none', async () => {
    await show([
      item(1, 'Lamp'),
      item(2, 'Drill', { price_condition: 'refurb' }),
      item(3, 'Kettle', { out_of_stock: true, price_gap: 'no_new_price' }),
      item(4, 'Chair', { price_gap: 'no_new_price' }),
      item(5, 'Desk', { last_price: null }),
    ]);
    expect(screen.getByRole('heading', { name: '5 items' })).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map(li => li.querySelector('p')!.textContent)).toEqual([
      '$30.00', '$30.00 · Refurbished', 'Out of stock', 'No new price at the moment', 'No price yet',
    ]);
    expect(screen.getByRole('link', { name: 'Lamp' })).toHaveAttribute('href', '/tracker/1');
  });

  it('one can be taken off; when that fails it stays, with the reason', async () => {
    const off = vi.spyOn(api, 'setTrackerWishlist').mockRejectedValueOnce(new Error('Made-up outage.')).mockResolvedValue();
    await show([item(1, 'Lamp'), item(2, 'Drill')]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Lamp' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't take Lamp off your wishlist. Made-up outage.");
    fireEvent.click(screen.getByRole('button', { name: 'Remove Lamp' }));
    await waitFor(() => expect(screen.queryByText('Lamp')).toBeNull());
    expect(off).toHaveBeenLastCalledWith(1, false);
    expect(screen.getByRole('heading', { name: '1 item' })).toHaveFocus();
    expect(screen.getByText('Lamp is off your wishlist.')).toHaveAttribute('role', 'status');
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("a removal that finishes doesn't take the keyboard from another field", async () => {
    let done!: () => void;
    vi.spyOn(api, 'setTrackerWishlist').mockReturnValue(new Promise(r => { done = () => r(undefined); }));
    await show([item(1, 'Lamp'), item(2, 'Drill')]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Lamp' }));
    screen.getByLabelText('The name guests see').focus();
    done();
    await waitFor(() => expect(screen.queryByText('Lamp')).toBeNull());
    expect(screen.getByLabelText('The name guests see')).toHaveFocus();
  });

  it('one at a time; and when the sign-in has ended, no error of its own', async () => {
    let fail!: (e: Error) => void;
    const off = vi.spyOn(api, 'setTrackerWishlist').mockReturnValue(new Promise((_r, j) => { fail = j; }));
    await show([item(1, 'Lamp'), item(2, 'Drill')]);
    fireEvent.click(screen.getByRole('button', { name: 'Remove Lamp' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove Drill' }));
    expect(off).toHaveBeenCalledTimes(1);
    fail(new SessionExpiredError());
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove Drill' })).toHaveAttribute('aria-disabled', 'false'));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText('Lamp')).toBeInTheDocument();
  });

  it('an empty list says how to add one', async () => {
    await show();
    expect(screen.getByText(/Nothing here yet/)).toBeInTheDocument();
  });
});

describe('the name guests see', () => {
  const field = () => screen.getByLabelText('The name guests see');

  it('is saved as its own setting, and the page shows what the server kept', async () => {
    const save = vi.spyOn(api, 'updateSettings').mockResolvedValue({ wishlist_name: 'Dana & Sam' });
    await show([], 'Dana');
    expect(field()).toHaveValue('Dana');
    expect(field()).toHaveAttribute('maxlength', '60');
    expect(screen.getByText(/called "Dana's Wishlist"/)).toBeInTheDocument();
    fireEvent.change(field(), { target: { value: ' Dana &  Sam' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByText('Saved.')).toBeInTheDocument();
    expect(save).toHaveBeenCalledWith({ wishlist_name: ' Dana &  Sam' });
    expect(field()).toHaveValue('Dana & Sam');
    expect(screen.getByText(/called "Dana & Sam's Wishlist"/)).toBeInTheDocument();
  });

  it('none: "A Wishlist"', async () => {
    await show();
    expect(screen.getByText(/called "A Wishlist"/)).toBeInTheDocument();
  });

  it('a server that knows no such setting: never "Saved."', async () => {
    vi.spyOn(api, 'updateSettings').mockResolvedValue({});
    await show([], 'Dana');
    fireEvent.change(field(), { target: { value: 'Sam' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the name. Reload the page and try again.");
    expect(field()).toHaveValue('Sam');
    expect(screen.queryByText('Saved.')).toBeNull();
  });

  it("a refused one stays typed, and the page doesn't say guests see it", async () => {
    vi.spyOn(api, 'updateSettings').mockRejectedValue(new Error('Made-up outage.'));
    await show([], 'Dana');
    fireEvent.change(field(), { target: { value: 'Sam' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't save the name. Made-up outage.");
    expect(field()).toHaveValue('Sam');
    expect(screen.getByText(/called "Dana's Wishlist"/)).toBeInTheDocument();
    expect(screen.queryByText('Saved.')).toBeNull();
  });
});
