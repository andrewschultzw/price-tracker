import { lazy, Suspense, useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { getPublicProduct, type PublicProduct } from '../api';
import { SafeLink } from '../components/SafeLink';
import { currencyFor, formatMoney } from '../lib/money';
import { errorText } from '../lib/error-text';
import { LoadFailed } from '../components/LoadFailed';

// Lazy-load PriceChart so the recharts bundle doesn't pull into the
// public-page initial paint until the data arrives.
const PriceChart = lazy(() => import('../components/PriceChart'));

/**
 * Imperatively set <title> + <meta> tags. Avoids pulling in
 * react-helmet-async just for a couple of head fields. Idempotent — the
 * effect re-runs whenever `product` changes and reuses existing nodes.
 */
function setMeta(name: string, content: string): void {
  // og:* uses the `property` attribute per OG spec; everything else uses `name`.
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

function formatPrice(value: number | null, currency: string): string {
  if (value === null) return '—';
  return formatMoney(value, currency);
}

function formatDate(value: string | null): string {
  if (!value) return '—';
  // value is ISO YYYY-MM-DD or YYYY-MM-DD HH:MM:SS — both parse natively.
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return value;
  return d.toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric' });
}

type LoadState =
  | { kind: 'loading' }
  | { kind: 'not-found' }
  | { kind: 'error'; message: string | null }
  | { kind: 'ready'; product: PublicProduct };

export default function PublicProductPage() {
  const { slug } = useParams<{ slug: string }>();
  // The answer for a slug, kept with the slug it was fetched for: until the
  // address's own answer arrives, the page shows as loading (never the
  // previous product's, right after an in-app move to another /p/ page).
  const [loaded, setLoaded] = useState<{ slug: string; state: LoadState } | null>(null);
  // A product also answers for its own current slug: after the address bar
  // is moved to it (below), the page keeps showing it while that reloads.
  const state = useMemo<LoadState>(() => (!slug
    ? { kind: 'not-found' }
    : loaded && (loaded.slug === slug || (loaded.state.kind === 'ready' && loaded.state.product.slug === slug))
      ? loaded.state
      : { kind: 'loading' }), [slug, loaded]);
  const navigate = useNavigate();

  // An old slug is answered (through a redirect) with the page's current
  // one: show that in the address bar, so it's the one copied and shared.
  // Only for the answer to the address now shown (`state` is never another's).
  const currentSlug = state.kind === 'ready' ? state.product.slug : null;
  useEffect(() => {
    if (currentSlug && slug && currentSlug !== slug) {
      navigate(`/p/${encodeURIComponent(currentSlug)}`, { replace: true });
    }
  }, [currentSlug, slug, navigate]);

  // Bumped by "Try again".
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // No slug: not found, worked out as the page renders.
    if (!slug) return;
    let cancelled = false;
    getPublicProduct(slug)
      .then(product => { if (!cancelled) setLoaded({ slug, state: { kind: 'ready', product } }); })
      .catch(err => {
        if (cancelled) return;
        if (err instanceof Error && err.message === 'NOT_FOUND') {
          setLoaded({ slug, state: { kind: 'not-found' } });
        } else {
          setLoaded({ slug, state: { kind: 'error', message: errorText(err) } });
        }
      });
    return () => { cancelled = true; };
  }, [slug, attempt]);

  useEffect(() => {
    if (state.kind !== 'ready') return;
    const { product } = state;
    const title = `${product.display_name} Price History — Price Tracker`;
    document.title = title;
    setMeta('description', `Price history and current low for ${product.display_name}.`);
    setMeta('og:title', title);
    setMeta('og:type', 'website');
    setMeta('og:description', `Price history and current low for ${product.display_name}.`);
  }, [state]);

  return (
    // Rendered inside App's shell (SiteHeader + <main>), like every other page.
    <div className="max-w-4xl mx-auto py-2">
        {state.kind === 'loading' && (
          <div className="flex items-center justify-center h-64 text-text-muted">Loading…</div>
        )}
        {state.kind === 'not-found' && (
          <div className="bg-surface border border-border rounded-xl p-8 text-center">
            <h1 className="text-xl font-semibold text-text mb-2">Product not found</h1>
            <p className="text-text-muted text-sm">
              The product you're looking for doesn't exist or hasn't been tracked yet.
            </p>
          </div>
        )}
        {state.kind === 'error' && (
          <LoadFailed what="this product" reason={state.message} onRetry={() => { setLoaded(null); setAttempt(n => n + 1); }} />
        )}
        {state.kind === 'ready' && <ProductView product={state.product} />}
    </div>
  );
}

function ProductView({ product }: { product: PublicProduct }) {
  const { pathname, search } = useLocation();
  const { user, loading } = useAuth();
  // The page's store (its key's domain) says the currency: a regional
  // store's prices are pounds, euros, Canadian dollars...
  const currency = currencyFor(product.normalized_url);
  // Adapt server's { date, price } shape to the PriceRecord shape PriceChart
  // expects (it uses `scraped_at` and ignores ids/currency for our needs).
  const chartData = product.price_history.map((row, i) => ({
    id: i,
    tracker_id: 0,
    price: row.price,
    currency,
    // Treat the date as start-of-day UTC; PriceChart adds 'Z' if missing.
    scraped_at: `${row.date} 00:00:00`,
  }));

  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold text-text mb-1">{product.display_name}</h1>
        <p className="text-xs text-text-muted break-words">
          <SafeLink href={product.product_url} className="hover:text-primary underline break-words">
            {product.normalized_url}
          </SafeLink>
        </p>
      </div>

      <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
        <StatCard label="Current low" value={formatPrice(product.lowest_current_price, currency)} />
        <StatCard label="All-time low" value={formatPrice(product.lowest_ever_price, currency)} />
        <StatCard label="Samples" value={String(product.sample_count)} />
        <StatCard label="First seen" value={formatDate(product.first_observed)} />
      </div>

      <div className="bg-surface border border-border rounded-xl p-4">
        <h2 className="text-sm font-semibold text-text-muted mb-3">Price history (daily)</h2>
        <Suspense fallback={<div className="flex items-center justify-center h-64 text-text-muted text-sm">Loading chart…</div>}>
          <PriceChart data={chartData} currency={currency} />
        </Suspense>
      </div>

      <p className="text-xs text-text-muted">
        Aggregated daily-low across all sellers tracked by Price Tracker users.
        {/* Not while /me is in flight: a signed-in visitor mustn't see a Sign in prompt flash. */}
        {!user && !loading && (
          <>
            {' '}Want alerts for this product?{' '}
            <Link to="/login" state={{ from: pathname + search }} className="text-primary hover:underline">Sign in</Link>.
          </>
        )}
      </p>

      <div className="mt-6 pt-4 border-t border-border text-center">
        <Link to="/deals" className="text-text-muted hover:text-primary text-sm">
          See trending deals across the community →
        </Link>
      </div>
    </div>
  );
}

function StatCard({ label, value }: { label: string; value: string }) {
  return (
    <div className="bg-surface border border-border rounded-xl px-4 py-3">
      <p className="text-xs text-text-muted">{label}</p>
      <p className="text-lg font-semibold text-text mt-0.5">{value}</p>
    </div>
  );
}
