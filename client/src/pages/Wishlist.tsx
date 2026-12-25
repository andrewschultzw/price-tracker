import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Copy, Gift, RefreshCw } from 'lucide-react';
import {
  getMyWishlist,
  getWishlistShareToken,
  rotateWishlistShareTokenApi,
  setTrackerWishlist,
  updateSettings,
  type OwnerWishlistItem,
} from '../api';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';
import { noPriceTitle, priceLabel, priceNow } from '../lib/condition';
import { currencyFor, formatMoney } from '../lib/money';
import { wishlistTitle } from '../lib/wishlist-title';
import useTitle from '../useTitle';

/** The server's limit (server/src/db/queries.ts WISHLIST_NAME_MAX). */
const NAME_MAX = 60;

const CARD = 'bg-surface border border-border rounded-xl p-4 sm:p-6';
const INPUT = 'flex-1 min-w-0 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:border-primary';
const PRIMARY = 'flex items-center gap-1 px-3 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50';

/**
 * The owner's own wishlist: the link to share, the items, and the name
 * guests see. It never says what was claimed, nor that anything was: the
 * server leaves claims out of everything the owner can read.
 */
export default function Wishlist() {
  const [shareUrl, setShareUrl] = useState<string | null>(null);
  // Null until they have loaded.
  const [items, setItems] = useState<OwnerWishlistItem[] | null>(null);
  const [name, setName] = useState('');
  const [loadError, setLoadError] = useState<string | null>(null);
  useTitle('Wishlist');

  const load = async () => {
    try {
      const [share, mine] = await Promise.all([getWishlistShareToken(), getMyWishlist()]);
      setShareUrl(share.share_url);
      setItems(mine.items);
      setName(mine.guest_name ?? '');
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  };
  useEffect(() => { load(); }, []);

  if (loadError) return <LoadFailed what="your wishlist" reason={loadError} onRetry={load} />;
  if (items === null || shareUrl === null) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>;
  }
  return (
    <div className="max-w-2xl mx-auto space-y-4">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold mb-1">
          <Gift className="w-6 h-6 text-primary" /> Wishlist
        </h1>
        <p className="text-text-muted text-sm">
          Share the link with gift-givers. They can see prices and claim items, but you'll never know which.
        </p>
      </div>
      <ShareLink url={shareUrl} onNewUrl={setShareUrl} />
      <Items items={items} onRemoved={id => setItems(prev => prev && prev.filter(i => i.id !== id))} />
      <GuestName saved={name} onSaved={setName} />
    </div>
  );
}

function ShareLink({ url, onNewUrl }: { url: string; onNewUrl: (url: string) => void }) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 2000);
    return () => clearTimeout(timer);
  }, [copied]);

  async function copy() {
    setError(null);
    setCopied(false);
    try {
      await navigator.clipboard.writeText(url);
      setCopied(true);
    } catch (e) {
      console.error('Could not copy the wishlist link', e);
      field.current?.select();
      setError("Couldn't copy the link. It's selected, so you can copy it yourself.");
    }
  }

  async function makeNew() {
    if (!confirm('Make a new link? The old link stops working.')) return;
    setBusy(true);
    setError(null);
    setCopied(false);
    try {
      onNewUrl((await rotateWishlistShareTokenApi()).share_url);
    } catch (e) {
      const reason = errorText(e);
      if (reason) await afterFailure(reason);
    } finally {
      setBusy(false);
    }
  }

  // The link may have changed all the same, with only the reply lost: then
  // the one shown here is dead. So look which one it is now.
  async function afterFailure(reason: string) {
    try {
      const now = (await getWishlistShareToken()).share_url;
      if (now === url) setError(`Couldn't make a new link. ${reason}`);
      else onNewUrl(now);
    } catch (e) {
      if (errorText(e)) setError(`Your link may have changed. Reload the page before you share it. ${reason}`);
    }
  }

  return (
    <section className={CARD}>
      <label htmlFor="wishlist-link" className="block text-lg font-semibold mb-2">Your link</label>
      <div className="flex gap-2 mb-3">
        <input
          id="wishlist-link"
          ref={field}
          readOnly
          value={url}
          onFocus={e => e.currentTarget.select()}
          className={`${INPUT} font-mono`}
        />
        <button type="button" onClick={copy} disabled={busy} className={`${PRIMARY} flex-shrink-0`}>
          <Copy className="w-4 h-4" />
          Copy link
        </button>
      </div>
      <p role="status" className={copied ? 'text-sm text-success mb-3' : 'sr-only'}>{copied ? 'Copied.' : ''}</p>
      {error && <p role="alert" className="text-sm text-danger mb-3">{error}</p>}
      <div className="flex items-center flex-wrap gap-x-3 gap-y-1 text-sm">
        <button
          type="button"
          onClick={makeNew}
          disabled={busy}
          className="flex items-center gap-1 font-medium text-text hover:text-danger disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${busy ? 'animate-spin' : ''}`} />
          Make a new link
        </button>
        <span className="text-text-muted">The old link stops working.</span>
      </div>
    </section>
  );
}

function Items({ items, onRemoved }: { items: OwnerWishlistItem[]; onRemoved: (id: number) => void }) {
  const [removing, setRemoving] = useState<number | null>(null);
  const [removed, setRemoved] = useState('');
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  async function remove(item: OwnerWishlistItem, button: HTMLElement) {
    // Not disabled meanwhile: that would drop the keyboard's place on the page.
    if (removing !== null) return;
    setRemoving(item.id);
    setRemoved('');
    setError(null);
    try {
      await setTrackerWishlist(item.id, false);
      onRemoved(item.id);
      setRemoved(`${item.name} is off your wishlist.`);
      // The button goes with its item: on to the heading, unless they have gone elsewhere since.
      if ([button, document.body].includes(document.activeElement as HTMLElement)) heading.current?.focus();
    } catch (e) {
      const reason = errorText(e);
      if (reason) setError(`Couldn't take ${item.name} off your wishlist. ${reason}`);
    } finally {
      setRemoving(null);
    }
  }

  return (
    <section className={CARD}>
      <h2 ref={heading} tabIndex={-1} className="text-lg font-semibold mb-2 focus:outline-none">
        {items.length} {items.length === 1 ? 'item' : 'items'}
      </h2>
      <p role="status" className="sr-only">{removed}</p>
      {error && <p role="alert" className="text-sm text-danger mb-3">{error}</p>}
      {items.length === 0 ? (
        <p className="text-sm text-text-muted">
          Nothing here yet. Open an item from your <Link to="/" className="text-primary hover:underline">dashboard</Link> and
          choose "Add to wishlist".
        </p>
      ) : (
        <ul className="divide-y divide-border">
          {items.map(item => (
            <li key={item.id} className="py-3 flex items-center gap-3">
              <div className="flex-1 min-w-0">
                <Link to={`/tracker/${item.id}`} className="font-medium text-text hover:text-primary no-underline break-words">
                  {item.name}
                </Link>
                <p className="text-sm text-text-muted">{priceText(item)}</p>
              </div>
              <button
                type="button"
                onClick={e => remove(item, e.currentTarget)}
                aria-disabled={removing !== null}
                aria-label={`Remove ${item.name}`}
                className="text-sm text-text-muted hover:text-danger aria-disabled:opacity-50 flex-shrink-0"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function priceText(item: OwnerWishlistItem): string {
  if (item.out_of_stock) return 'Out of stock';
  const price = priceNow(item);
  if (price === null) return noPriceTitle(item.price_gap) ?? 'No price yet';
  const label = priceLabel(item.price_condition);
  return `${formatMoney(price, currencyFor(item.normalized_url ?? item.url))}${label ? ` · ${label}` : ''}`;
}

function GuestName({ saved, onSaved }: { saved: string; onSaved: (name: string) => void }) {
  const [typed, setTyped] = useState(saved);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    setBusy(true);
    setDone(false);
    setError(null);
    try {
      // The server tidies it (one line, no odd characters): show what it kept.
      const kept = (await updateSettings({ wishlist_name: typed })).wishlist_name;
      // A server from before this setting answers without it, and saved nothing.
      if (kept === undefined) throw new Error('Reload the page and try again.');
      setTyped(kept);
      onSaved(kept);
      setDone(true);
    } catch (err) {
      const reason = errorText(err);
      if (reason) setError(`Couldn't save the name. ${reason}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} className={CARD}>
      <label htmlFor="wishlist-name" className="block text-lg font-semibold mb-2">The name guests see</label>
      <div className="flex gap-2 mb-2">
        <input
          id="wishlist-name"
          value={typed}
          onChange={e => { setTyped(e.target.value); setDone(false); }}
          maxLength={NAME_MAX}
          readOnly={busy}
          aria-describedby="wishlist-name-now"
          className={INPUT}
        />
        <button type="submit" aria-disabled={busy} className={`${PRIMARY} aria-disabled:opacity-50 flex-shrink-0`}>Save</button>
      </div>
      <p id="wishlist-name-now" className="text-sm text-text-muted break-words">
        Your list is called "{wishlistTitle(saved)}". Leave it empty to show no name.
      </p>
      <p role="status" className={done ? 'text-sm text-success mt-2' : 'sr-only'}>{done ? 'Saved.' : ''}</p>
      {error && <p role="alert" className="text-sm text-danger mt-2">{error}</p>}
    </form>
  );
}
