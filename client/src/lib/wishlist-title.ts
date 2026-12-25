/** What a shared list is called: by its owner's name, or by none. */
export const wishlistTitle = (name: string | null | undefined): string => (name ? `${name}'s Wishlist` : 'A Wishlist');
