import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Gift } from 'lucide-react';
import { getMyWishlist } from '../api';
import { errorText } from '../lib/error-text';
import { wishlistTitle } from '../lib/wishlist-title';
import { LoadFailed } from './LoadFailed';

/** Settings: what guests see the list called now, and the way to the page where its link and name are. */
export function WishlistCard({ reloadOn = 0 }: {
  /** Changes when something else on the page may have changed the name. */
  reloadOn?: number;
}) {
  // Undefined until it has loaded.
  const [name, setName] = useState<string | undefined>();
  const [loadError, setLoadError] = useState<string | null>(null);

  const latest = useRef(0);

  const load = async () => {
    const mine = ++latest.current;
    try {
      const { guest_name } = await getMyWishlist();
      if (mine !== latest.current) return; // asked again since
      setName(guest_name);
      setLoadError(null);
    } catch (e) {
      if (mine === latest.current) setLoadError(errorText(e));
    }
  };
  useEffect(() => { load(); }, [reloadOn]);

  return (
    <section className="bg-surface border border-border rounded-xl p-4 sm:p-6">
      <h2 className="flex items-center gap-2 text-lg font-semibold mb-3">
        <Gift className="w-5 h-5 text-primary" /> Wishlist
      </h2>
      {loadError ? (
        <div className="mb-3"><LoadFailed compact what="the name guests see" reason={loadError} onRetry={load} /></div>
      ) : name !== undefined && (
        <p className="text-text text-sm mb-1 break-words">Guests see "{wishlistTitle(name)}".</p>
      )}
      <p className="text-text-muted text-sm">
        Change the name, copy your link or remove items on{' '}
        <Link to="/wishlist" className="text-primary hover:underline">your wishlist page</Link>.
      </p>
    </section>
  );
}
