import { useEffect, useRef, useState } from 'react';
import { useParams } from 'react-router-dom';
import { getBuyIntent, approveBuyIntent, resolveBuyIntent, type BuyIntentView } from '../api';
import { SafeLink, safeHttpUrl } from '../components/SafeLink';
import { currencyFor, formatMoney } from '../lib/money';
import { LoadFailed } from '../components/LoadFailed';
import { errorText } from '../lib/error-text';

type State =
  | { kind: 'loading' }
  | { kind: 'ready'; data: BuyIntentView }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string | null };

/** The largest price the server takes (routes/buy.ts). */
const MAX_PRICE = 1_000_000;

/** Where it stands. The app itself never buys anything. */
const STATUS_TEXT: Record<string, string> = {
  armed: 'Not used yet',
  approved: 'Waiting to hear if you bought it',
  purchased: 'You bought it',
  not_completed: "You didn't buy it",
  canceled: "Not valid any more: buying help was stopped, or the store's link was changed",
  expired: 'This link has run out',
};

/** What a failed Approve or Resolve tells the user. Never the raw error. */
function failureMessage(err: unknown): string {
  const status = (err as { status?: number } | null)?.status;
  if (status === 429) return 'Too many requests, try again in a moment.';
  if (status === 409) return 'This purchase changed meanwhile. Here is where it stands now.';
  // TODO(debt): a session-expired error has no status either (tasks/todo.md).
  if (status === undefined) return "Couldn't reach the server. Check your connection and try again.";
  return 'Something went wrong. Try again.';
}

/** The price typed, as a number the server takes, or null. */
function parsePrice(text: string): number | null {
  if (text.trim() === '') return null;
  const n = Number(text);
  if (!Number.isFinite(n) || n < 0 || n > MAX_PRICE) return null;
  return Math.round(n * 100) / 100;
}

/**
 * One page per token: a new token mounts a fresh page, so a late reply for
 * the token before (its intent and price) can never land on this one and be
 * sent with this token's Yes.
 */
export default function Buy() {
  const { token } = useParams<{ token: string }>();
  return <BuyIntentPage key={token} token={token} />;
}

function BuyIntentPage({ token }: { token: string | undefined }) {
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [busy, setBusy] = useState(false);
  // Set at once, unlike busy: a double click lands before the re-render
  // that disables the button.
  const inFlight = useRef(false);
  const [notice, setNotice] = useState('');
  const [paid, setPaid] = useState('');
  // Prefilled once: a reload (after a 409, say) keeps what the owner typed.
  const prefilled = useRef(false);

  const load = () => {
    if (!token) { setState({ kind: 'not-found' }); return; }
    setState({ kind: 'loading' });
    getBuyIntent(token)
      .then(data => {
        if (!prefilled.current) {
          prefilled.current = true;
          setPaid(data.intent.price_at_arm.toFixed(2));
        }
        setState({ kind: 'ready', data });
      })
      .catch(err => setState(err.message === 'NOT_FOUND'
        ? { kind: 'not-found' }
        : { kind: 'error', message: errorText(err) }));
  };
  useEffect(load, [token]); // eslint-disable-line react-hooks/exhaustive-deps

  // Before any early return: hooks run in the same order on every render.
  const loaded = state.kind === 'ready' ? state.data : null;
  const unsafeStoreLink = loaded !== null && loaded.buyUrl !== null && safeHttpUrl(loaded.buyUrl) === null;
  const loadedTrackerId = loaded?.tracker.id;
  useEffect(() => {
    if (unsafeStoreLink) {
      // No token in the log: it is the bearer capability for this page.
      console.error('buy: refusing to link a non-http(s) buy URL', { trackerId: loadedTrackerId });
    }
  }, [unsafeStoreLink, loadedTrackerId]);

  if (state.kind === 'loading') return <div className="p-6">Loading…</div>;
  if (state.kind === 'not-found') return <div className="p-6">This purchase link isn't valid anymore.</div>;
  if (state.kind === 'error') return <LoadFailed what="this purchase" reason={state.message} onRetry={load} />;

  const { intent, tracker, buyUrl } = state.data;
  // The store's currency, from its buy link (armed buys are amazon.com only
  // today, so dollars); no link: dollars.
  const currency = currencyFor(buyUrl);
  const isOpen = intent.status === 'armed' || intent.status === 'approved';
  const paidPrice = parsePrice(paid);

  /** Run one Approve or Resolve call; a failure is shown, logged and never thrown. */
  const run = async (step: 'approve' | 'resolve', call: () => Promise<unknown>) => {
    if (!token || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setNotice('');
    try {
      await call();
      load();
    } catch (err) {
      // No token in the log: it is the bearer capability for this page.
      // TODO(debt): a rejection with no object throws here (tasks/todo.md).
      console.error(`buy: ${step} failed`, { trackerId: tracker.id, status: (err as { status?: number }).status });
      setNotice(failureMessage(err));
      if ((err as { status?: number }).status === 409) load();
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  // The store page opens from a link the user clicks (below), never from
  // script after the call: a browser can block that as a popup.
  const onApprove = () => run('approve', () => approveBuyIntent(token!));
  const onResolve = (outcome: 'purchased' | 'not_completed') => run('resolve', () =>
    resolveBuyIntent(token!, outcome, outcome === 'purchased' ? paidPrice ?? undefined : undefined));

  return (
    <div className="max-w-md mx-auto p-6 space-y-4">
      <h1 className="text-xl font-semibold">🛒 {tracker.name}</h1>
      <div className="rounded-lg border p-4 space-y-1">
        {/* Dollars: only amazon.com sellers arm (#154); a regional arm needs its store's currency. */}
        <div>Price: <strong>{formatMoney(intent.price_at_arm, currency)}</strong></div>
        <div className="text-sm text-gray-500">Your target: {formatMoney(intent.threshold_at_arm, currency)} · Qty {intent.quantity}</div>
        <div className="text-sm text-gray-500">{STATUS_TEXT[intent.status] ?? intent.status}</div>
      </div>

      {notice && <div role="alert" className="text-sm text-red-600">{notice}</div>}

      {intent.status === 'armed' && (
        <button
          disabled={busy}
          onClick={onApprove}
          className="w-full rounded-lg bg-amber-500 text-white py-3 font-medium disabled:opacity-50"
        >
          Next: open it on Amazon
        </button>
      )}

      {intent.status === 'approved' && (
        <div className="space-y-3">
          <div className="text-sm">Open it on Amazon and buy it there, then come back and tell us if it went through.</div>
          {buyUrl && !unsafeStoreLink && (
            <SafeLink
              href={buyUrl}
              className="block w-full text-center rounded-lg bg-amber-500 text-white py-3 font-medium"
            >
              Open on Amazon
            </SafeLink>
          )}
          {unsafeStoreLink && (
            <div role="alert" className="text-sm text-red-600">The store link didn't look safe to open.</div>
          )}
          <div className="text-sm font-medium">Did it go through?</div>
          <label className="block text-sm">
            Price you paid (each)
            <span className="flex items-center gap-1 mt-1">
              $
              <input
                type="number"
                inputMode="decimal"
                min="0"
                max={MAX_PRICE}
                step="0.01"
                value={paid}
                onChange={e => setPaid(e.target.value)}
                aria-invalid={paidPrice === null}
                className="w-32 rounded border px-2 py-1"
              />
            </span>
          </label>
          {paidPrice === null && (
            <div className="text-xs text-red-600">Enter the price you paid, from 0 to {MAX_PRICE.toLocaleString('en-US')}.</div>
          )}
          <div className="flex gap-3">
            <button
              disabled={busy || paidPrice === null}
              onClick={() => onResolve('purchased')}
              className="flex-1 rounded-lg bg-green-600 text-white py-2 disabled:opacity-50"
            >
              Yes, bought it
            </button>
            <button
              disabled={busy}
              onClick={() => onResolve('not_completed')}
              className="flex-1 rounded-lg border py-2 disabled:opacity-50"
            >
              No
            </button>
          </div>
        </div>
      )}

      {!isOpen && (
        <div className="text-sm text-gray-500">
          There is nothing more to do here.
        </div>
      )}
    </div>
  );
}
