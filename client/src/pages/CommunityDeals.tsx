import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ArrowRight } from 'lucide-react';
import { getCommunityDeals, type DealFeedEntry } from '../api';
import { currencyFor, formatMoney } from '../lib/money';

/**
 * Imperatively set <title> + <meta> tags. Same pattern as PublicProduct —
 * keeps us off the react-helmet-async dependency for one or two head fields.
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

function fmtHoursAgo(hours: number): string {
  if (hours < 1) return 'Just now';
  if (hours < 24) return `${Math.round(hours)}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}


type LoadState =
  | { kind: 'loading' }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; entries: DealFeedEntry[] };

export default function CommunityDealsPage() {
  const [state, setState] = useState<LoadState>({ kind: 'loading' });

  useEffect(() => {
    // Runs once, from the initial 'loading' state.
    let cancelled = false;
    getCommunityDeals()
      // Only prices at or below their threshold are deals.
      .then(res => { if (!cancelled) setState({ kind: 'ready', entries: res.entries.filter(e => dropPctLabel(e.drop_pct) !== null) }); })
      .catch(err => {
        if (cancelled) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : 'Unknown error' });
      });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    const title = 'Community Deals — Price Tracker';
    document.title = title;
    setMeta(
      'description',
      'Biggest threshold-beating price drops across the Price Tracker community in the last 7 days.',
    );
    setMeta('og:title', title);
    setMeta('og:type', 'website');
    setMeta(
      'og:description',
      'Biggest threshold-beating price drops across the Price Tracker community in the last 7 days.',
    );
  }, []);

  return (
    // Rendered inside App's shell (SiteHeader + <main>), like every other page.
    <div>
        <div className="mb-6">
          <h1 className="text-2xl font-bold text-text mb-1">Community Deals</h1>
          <p className="text-text-muted text-sm">
            Biggest drops across the Price Tracker community in the last 7 days.
          </p>
        </div>

        {state.kind === 'loading' && (
          <div className="flex items-center justify-center h-64 text-text-muted">Loading…</div>
        )}
        {state.kind === 'error' && (
          <div className="bg-danger/10 border border-danger/30 text-danger rounded-xl p-4 text-sm">
            Something went wrong loading the deal feed. ({state.message})
          </div>
        )}
        {state.kind === 'ready' && state.entries.length === 0 && (
          <div className="bg-surface border border-border rounded-xl p-8 text-center">
            <h2 className="text-lg font-semibold text-text mb-2">No deals yet — check back soon</h2>
            <p className="text-text-muted text-sm">
              When tracked products hit their thresholds, they'll show up here.
            </p>
          </div>
        )}
        {state.kind === 'ready' && state.entries.length > 0 && (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {state.entries.map(e => (
              <DealCard key={e.slug} entry={e} />
            ))}
          </div>
        )}
    </div>
  );
}

/** "18% below threshold"; below it by less than half a percent, "<1% below
 *  threshold"; exactly at it, "At threshold". Null for a price above it (or a
 *  bad number): a negative "below" is never shown. */
function dropPctLabel(dropPct: number): string | null {
  if (!Number.isFinite(dropPct) || dropPct < 0) return null;
  if (dropPct === 0) return 'At threshold';
  const pct = Math.round(dropPct * 100);
  return pct === 0 ? '<1% below threshold' : `${pct}% below threshold`;
}

function DealCard({ entry }: { entry: DealFeedEntry }) {
  const dropLabel = dropPctLabel(entry.drop_pct);
  return (
    <Link
      to={`/p/${entry.slug}`}
      className="bg-surface border border-border rounded-xl p-4 hover:border-primary/50 transition-colors no-underline block"
    >
      <h3 className="text-sm font-semibold text-text mb-1 line-clamp-2">{entry.display_name}</h3>
      <p className="text-xl font-bold text-text mb-2">{formatMoney(entry.current_price, currencyFor(entry.normalized_url))}</p>
      <p className="text-xs text-text-muted mb-3">
        <span className="text-success font-medium">{dropLabel}</span>
        <span className="mx-1.5">•</span>
        {fmtHoursAgo(entry.hours_ago)}
      </p>
      <p className="text-xs text-primary flex items-center gap-1">
        View price history
        <ArrowRight className="w-3 h-3" />
      </p>
    </Link>
  );
}
