import { beforeEach, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { WishlistCard } from './WishlistCard';
import * as api from '../api';

beforeEach(() => vi.restoreAllMocks());
const show = () => render(<MemoryRouter><WishlistCard /></MemoryRouter>);

it.each([
  ['Dana', 'Guests see "Dana\'s Wishlist".'], // saved, or the account's own: the server says which name guests get
  ['', 'Guests see "A Wishlist".'],
])('with the name %j, says what guests see, and leads to the page', async (guest_name, said) => {
  vi.spyOn(api, 'getMyWishlist').mockResolvedValue({ items: [], count: 0, guest_name });
  show();
  expect(await screen.findByText(said)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'your wishlist page' })).toHaveAttribute('href', '/wishlist');
});

it('asks again when something else may have changed the name; a late first answer changes nothing', async () => {
  let first!: (v: api.OwnerWishlist) => void;
  vi.spyOn(api, 'getMyWishlist').mockReturnValueOnce(new Promise(r => { first = r; }))
    .mockResolvedValue({ items: [], count: 0, guest_name: 'Dana' });
  const { rerender } = show();
  rerender(<MemoryRouter><WishlistCard reloadOn={1} /></MemoryRouter>);
  expect(await screen.findByText('Guests see "Dana\'s Wishlist".')).toBeInTheDocument();
  await act(async () => first({ items: [], count: 0, guest_name: '' }));
  expect(screen.getByText('Guests see "Dana\'s Wishlist".')).toBeInTheDocument();
});

it("says it couldn't load the name, never that there is none, and tries again", async () => {
  vi.spyOn(api, 'getMyWishlist').mockRejectedValueOnce(new Error('Made-up outage.'))
    .mockResolvedValue({ items: [], count: 0, guest_name: 'Dana' });
  show();
  expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the name guests see. Made-up outage.");
  expect(screen.queryByText(/Guests see/)).toBeNull();
  expect(screen.getByRole('link', { name: 'your wishlist page' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Guests see "Dana\'s Wishlist".')).toBeInTheDocument();
});
