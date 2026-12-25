import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { BarChart3, Gift, ExternalLink, Check, X } from 'lucide-react';
import { SafeLink } from '../components/SafeLink';
import { VerdictPill } from '../components/VerdictPill';
import { noPriceTitle, priceLabel } from '../lib/condition';
import { currencyFor, formatMoney } from '../lib/money';
import {
  getPublicWishlist,
  claimWishlistItem,
  unclaimWishlistItem,
  forgetEndedSignIn,
  SIGN_IN_ENDED,
  type HttpError,
  type PublicWishlist,
} from '../api';
import { wishlistTitle } from '../lib/wishlist-title';
import { errorText } from '../lib/error-text';
import { LoadFailed } from '../components/LoadFailed';

/**
 * Imperatively set <title> + <meta> tags. Mirrors PublicProduct's setMeta —
 * keeps the public surface consistent without pulling in react-helmet.
 */
function setMeta(name: string, content: string): void {
  const isOg = name.startsWith('og:');
  const selector = isOg ? `meta[property="${name}"]` : `meta[name="${name}"]`;
  let el = document.querySelector(selector) as HTMLMetaElement | null;
  if (!el) {
    el = document.createElement('meta');
    if (isOg) el.setAttribute('property', name);
    else el.setAttribute('name', name);
    document.head.appendChild(el);
  }
  el.setAttribute('content', content);
}

// The server says the item's currency (from where its link led, so a share
// link counts as its store); an older server doesn't, so go by the link.
function formatPrice(value: number | null, item: { url: string | null; currency?: string }): string {
  if (value === null) return '—';
  return formatMoney(value, item.currency ?? currencyFor(item.url));
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string | null; signInEnded?: boolean }
  | { kind: 'ready'; data: PublicWishlist };

/**
 * The claim tokens this browser holds for a wishlist's items (tracker id ->
 * claim token), from localStorage, so "you claimed this" survives reloads.
 */
function storedClaims(token: string | undefined): Record<number, string> {
  const claims: Record<number, string> = {};
  if (!token) return claims;
  const prefix = `wishlist_claim_${token}_`;
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(prefix)) {
      const trackerId = Number(key.slice(prefix.length));
      const claimToken = localStorage.getItem(key);
      if (Number.isFinite(trackerId) && claimToken) {
        claims[trackerId] = claimToken;
      }
    }
  }
  return claims;
}

/**
 * Anonymous public view of a user's wishlist. Reachable only via the share
 * token in the URL. Gift-givers can:
 *   - see name/price/AI-pill/retailer link for each item
 *   - click "Claim this gift" — server returns a claim_token saved in
 *     localStorage so this visitor can later un-claim ("changed my mind")
 *   - see "Already claimed by someone" on items claimed by other visitors
 *   - see "You claimed this — undo" on items where this browser holds the
 *     claim_token in localStorage
 *
 * The wishlist owner deliberately CANNOT see claim status anywhere in the
 * app — that's the whole surprise-preservation invariant. Signed in, they
 * get this page without claims or claim buttons (`own_list`).
 */
export default function WishlistPublic() {
  const { token } = useParams<{ token: string }>();
  const { pathname } = useLocation();
  // The answer for a token, kept with the token it was fetched for: until
  // the address's own answer arrives, the page shows as loading.
  const [loaded, setLoaded] = useState<{ token: string; state: LoadState } | null>(null);
  const state = useMemo<LoadState>(() => (!token
    ? { kind: 'not-found' }
    : loaded?.token === token ? loaded.state : { kind: 'loading' }), [token, loaded]);
  const showWishlist = (forToken: string, data: PublicWishlist) =>
    setLoaded({ token: forToken, state: { kind: 'ready', data } });
  // Counts the reads: an answer overtaken by a newer read is dropped, so a
  // guest's late one can't replace the owner's view.
  const reads = useRef(0);
  // The list the page is on now: a late answer about another one is dropped.
  const current = useRef(token);
  // Bumped by "Try again".
  const [attempt, setAttempt] = useState(0);
  const reload = () => {
    setLoaded(null);
    setAttempt(n => n + 1);
  };
  // Map of tracker_id → claim_token (i.e. items THIS visitor has claimed and
  // can un-claim), read again from localStorage when the token changes.
  const [claims, setClaims] = useState(() => ({ token, map: storedClaims(token) }));
  if (claims.token !== token) setClaims({ token, map: storedClaims(token) });
  const myClaims = claims.map;
  const setMyClaims = (update: (prev: Record<number, string>) => Record<number, string>) =>
    setClaims(prev => ({ token: prev.token, map: update(prev.map) }));
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    current.current = token;
    // No token: not found, worked out as the page renders.
    if (!token) return;
    let cancelled = false;
    reads.current += 1;
    getPublicWishlist(token)
      .then(data => {
        if (!cancelled) showWishlist(token, data);
      })
      .catch(err => {
        if (cancelled) return;
        if (err instanceof Error && err.message === 'NOT_FOUND') {
          setLoaded({ token, state: { kind: 'not-found' } });
        } else {
          setLoaded({
            token,
            state: { kind: 'error', message: errorText(err), signInEnded: (err as HttpError | null)?.code === SIGN_IN_ENDED },
          });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [token, attempt]);

  useEffect(() => {
    if (state.kind !== 'ready') return;
    const { data } = state;
    const title = data.display_name
      ? `${data.display_name}'s Wishlist — Price Tracker`
      : 'Wishlist — Price Tracker';
    document.title = title;
    setMeta(
      'description',
      'A shared wishlist on Price Tracker. Claim items to coordinate gifts.',
    );
    setMeta('og:title', title);
    setMeta('og:type', 'website');
  }, [state]);

  async function readAgain(forToken: string) {
    if (forToken !== current.current) return;
    const read = ++reads.current;
    const data = await getPublicWishlist(forToken);
    if (read === reads.current) showWishlist(forToken, data);
  }

  /** After a change that went through: a failure here mustn't read as if it hadn't. */
  async function refresh(done: string) {
    if (!token) return;
    try {
      await readAgain(token);
    } catch (err) {
      console.error('Could not read the wishlist again', err);
      setActionError(`${done}, but the list couldn't be refreshed. Reload the page to see it.`);
    }
  }

  /** A refused claim or undo. On their own list, the owner's view replaces what was shown. */
  function claimFailed(err: unknown) {
    setActionError(errorText(err));
    if ((err as HttpError | null)?.code === 'own_wishlist') reload();
  }

  /** Someone who can't sign in again would otherwise never see the list in this browser. */
  async function openAsGuest() {
    if (!token) return;
    try {
      await forgetEndedSignIn();
      reload();
    } catch (err) {
      if (token !== current.current) return;
      setLoaded({ token, state: { kind: 'error', message: errorText(err), signInEnded: true } });
    }
  }

  async function handleClaim(trackerId: number) {
    if (!token) return;
    setActionError(null);
    try {
      const { claim_token } = await claimWishlistItem(token, trackerId);
      localStorage.setItem(`wishlist_claim_${token}_${trackerId}`, claim_token);
      setMyClaims(prev => ({ ...prev, [trackerId]: claim_token }));
      await refresh('Claimed');
    } catch (e) {
      if (e instanceof Error && e.message === 'ALREADY_CLAIMED') {
        setActionError('Someone else just claimed this. Refreshing…');
        await readAgain(token).catch(err => console.error('Could not read the wishlist again', err));
      } else {
        claimFailed(e);
      }
    }
  }

  async function handleUnclaim(trackerId: number) {
    if (!token) return;
    const claimToken = myClaims[trackerId];
    if (!claimToken) return;
    setActionError(null);
    try {
      await unclaimWishlistItem(token, trackerId, claimToken);
      localStorage.removeItem(`wishlist_claim_${token}_${trackerId}`);
      setMyClaims(prev => {
        const next = { ...prev };
        delete next[trackerId];
        return next;
      });
      await refresh('Claim removed');
    } catch (e) {
      claimFailed(e);
    }
  }

  return (
    <div className="min-h-screen bg-bg">
      <header className="border-b border-border bg-surface">
        <div className="max-w-4xl mx-auto px-4 py-3 flex items-center justify-between">
          <Link to="/" className="flex items-center gap-2 text-lg font-bold text-text no-underline">
            <BarChart3 className="w-6 h-6 text-primary" />
            Price Tracker
          </Link>
          {/* Not twice: a sign-in that has ended has its own button below. */}
          {!(state.kind === 'ready' && state.data.own_list) && !(state.kind === 'error' && state.signInEnded) && (
            <Link to="/login" state={{ from: pathname }} className="text-sm text-primary hover:underline">
              Sign in
            </Link>
          )}
        </div>
      </header>

      <main className="max-w-4xl mx-auto px-4 py-8">
        {state.kind === 'loading' && (
          <div className="flex items-center justify-center h-64 text-text-muted">
            Loading…
          </div>
        )}
        {state.kind === 'not-found' && (
          <div className="bg-surface border border-border rounded-xl p-8 text-center">
            <h1 className="text-xl font-semibold text-text mb-2">
              This wishlist link isn't valid
            </h1>
            <p className="text-text-muted text-sm">
              The owner may have made a new one. Ask them for it.
            </p>
          </div>
        )}
        {state.kind === 'error' && !state.signInEnded && (
          <LoadFailed what="this wishlist" reason={state.message} onRetry={reload} />
        )}
        {/* Trying again can't help here: only signing in, or giving the sign-in up. */}
        {state.kind === 'error' && state.signInEnded && (
          <div className="flex flex-col items-center justify-center gap-3 min-h-64 text-center px-4 py-8">
            <div role="alert" className="flex flex-col gap-2">
              <p className="text-text font-medium">Couldn't load this wishlist.</p>
              {state.message && <p className="text-sm text-text-muted">{state.message}</p>}
            </div>
            <Link
              to="/login"
              state={{ from: pathname }}
              className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors no-underline"
            >
              Sign in
            </Link>
            <p className="text-sm text-text-muted">
              Someone else's list?{' '}
              <button type="button" onClick={openAsGuest} className="text-primary hover:underline cursor-pointer">
                Sign out and open it as a guest
              </button>
            </p>
          </div>
        )}
        {state.kind === 'ready' && (
          <WishlistView
            data={state.data}
            myClaims={myClaims}
            actionError={actionError}
            onClaim={handleClaim}
            onUnclaim={handleUnclaim}
          />
        )}
      </main>
    </div>
  );
}

function WishlistView({
  data,
  myClaims,
  actionError,
  onClaim,
  onUnclaim,
}: {
  data: PublicWishlist;
  myClaims: Record<number, string>;
  actionError: string | null;
  onClaim: (trackerId: number) => void;
  onUnclaim: (trackerId: number) => void;
}) {
  const title = wishlistTitle(data.display_name);
  return (
    <div className="space-y-6">
      <div>
        <h1 className="flex items-center gap-2 text-2xl font-bold text-text mb-1">
          <Gift className="w-6 h-6 text-primary" /> {title}
        </h1>
        <p className="text-sm text-text-muted">
          {data.own_list
            ? "This is your own list, so we don't show what was claimed."
            : 'Pick something to gift. Items already claimed by others are marked.'}
        </p>
      </div>

      {actionError && (
        <div className="bg-danger/10 border border-danger/30 text-danger rounded-lg px-3 py-2 text-sm">
          {actionError}
        </div>
      )}

      {data.items.length === 0 ? (
        <div className="bg-surface border border-border rounded-xl p-8 text-center">
          <p className="text-text-muted text-sm">
            No items yet — the owner hasn't added anything.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
          {data.items.map(item => {
            const minePending = myClaims[item.tracker_id];
            return (
              <div
                key={item.tracker_id}
                className="bg-surface border border-border rounded-xl p-4 flex flex-col gap-2"
              >
                <h2 className="text-base font-semibold text-text break-words">
                  {item.name}
                </h2>
                <div className="flex items-baseline gap-3">
                  {item.out_of_stock || item.no_new_price ? (
                    <span className="text-base font-bold text-text">
                      {item.out_of_stock ? 'Out of stock' : noPriceTitle('no_new_price')}
                    </span>
                  ) : (
                    <span className="text-xl font-bold text-text">
                      {formatPrice(item.last_price, item)}
                    </span>
                  )}
                  {!item.out_of_stock && priceLabel(item.price_condition) && (
                    <span className="text-sm text-text-muted">{priceLabel(item.price_condition)}</span>
                  )}
                  {item.ai_verdict_tier && (
                    <VerdictPill tier={item.ai_verdict_tier} />
                  )}
                </div>
                {item.ai_verdict_reason && (
                  <p className="text-xs text-text-muted break-words">{item.ai_verdict_reason}</p>
                )}
                {item.url && (
                  <SafeLink
                    href={item.url}
                    className="text-xs text-text-muted hover:text-primary flex items-center gap-1 truncate"
                  >
                    <span className="truncate">{item.url}</span>
                    <ExternalLink className="w-3 h-3 flex-shrink-0" />
                  </SafeLink>
                )}

                {!data.own_list && <div className="mt-2">
                  {minePending ? (
                    <button
                      onClick={() => onUnclaim(item.tracker_id)}
                      className="w-full flex items-center justify-center gap-1 px-3 py-2 bg-success/15 hover:bg-success/25 text-success rounded-lg text-sm font-medium transition-colors"
                    >
                      <Check className="w-4 h-4" />
                      You claimed this — undo
                    </button>
                  ) : item.is_claimed ? (
                    <button
                      disabled
                      className="w-full flex items-center justify-center gap-1 px-3 py-2 bg-surface-hover text-text-muted rounded-lg text-sm font-medium cursor-not-allowed"
                    >
                      <X className="w-4 h-4" />
                      Already claimed by someone
                    </button>
                  ) : (
                    <button
                      onClick={() => onClaim(item.tracker_id)}
                      className="w-full flex items-center justify-center gap-1 px-3 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors"
                    >
                      <Gift className="w-4 h-4" />
                      Claim this gift
                    </button>
                  )}
                </div>}
              </div>
            );
          })}
        </div>
      )}

      <p className="text-xs text-text-muted text-center pt-4 border-t border-border">
        Powered by Price Tracker —{' '}
        <Link to="/login" className="text-primary hover:underline">
          track your own prices
        </Link>
      </p>
    </div>
  );
}
