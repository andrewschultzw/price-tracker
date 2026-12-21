import { useEffect, useState } from 'react';
import { PauseCircle, Play } from 'lucide-react';
import { getPausedStores, resumePausedStore, type PausedStore } from '../api';
import { formatLocalTime } from '../lib/local-time';

// The server's backoff: 1, then 3, then 7 days (capped).
const PAUSE_DAYS = [1, 3, 7];

function pauseLength(step: number): string {
  const days = PAUSE_DAYS[Math.min(Math.max(step, 1), PAUSE_DAYS.length) - 1];
  return `a ${days}-day pause`;
}

/**
 * Admin: stores the patient browser is backing off from after being turned
 * away, with a way to resume one early. Renders nothing while none is paused.
 */
export function PausedStoresCard() {
  const [stores, setStores] = useState<PausedStore[] | null>(null);
  const [error, setError] = useState('');
  const [resuming, setResuming] = useState<string | null>(null);

  /** Returns false (and says why) when the list can't be loaded. */
  // State is set only once the list arrives (or fails), never as the load starts.
  const load = (): Promise<boolean> => getPausedStores().then(
    res => {
      setStores(res.paused_hosts);
      return true;
    },
    () => {
      // Don't hide a resume error that came first.
      setError(prev => prev || "Couldn't load the patient browser's paused stores.");
      return false;
    },
  );

  useEffect(() => { void load(); }, []);

  const resume = async (host: string) => {
    setResuming(host);
    setError('');
    try {
      await resumePausedStore(host);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not resume this store');
    }
    // Either way the list may have changed (a pause can run out on its own).
    // A failed reload keeps the rows we have and says so.
    await load();
    setResuming(null);
  };

  if (stores === null) {
    return error ? <div role="alert" className="mb-6 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{error}</div> : null;
  }
  if (stores.length === 0 && !error) return null;

  return (
    <section className="mb-6 bg-surface border border-border rounded-xl p-4">
      <h2 className="flex items-center gap-2 text-sm font-semibold text-text mb-1">
        <PauseCircle className="w-4 h-4 text-warning" aria-hidden="true" />
        Patient browser: paused stores
      </h2>
      <p className="text-xs text-text-muted mb-3">
        Resume a store after you've opened it in the patient browser yourself, then use Check Now on its
        tracker. If the store turns it away again, the next pause is longer.
      </p>
      {stores.length > 0 && (
        <ul className="divide-y divide-border">
          {stores.map(s => (
            <li key={s.host} className="flex items-center justify-between gap-3 py-2 text-sm">
              <div>
                <div className="font-medium text-text">{s.host}</div>
                <div className="text-xs text-text-muted">
                  turned the patient browser away; it tries again {formatLocalTime(new Date(s.until))} ({pauseLength(s.deny_step)})
                </div>
              </div>
              <button
                type="button"
                onClick={() => void resume(s.host)}
                disabled={resuming !== null}
                aria-label={`Resume now: ${s.host}`}
                aria-busy={resuming === s.host}
                className="flex shrink-0 items-center gap-1 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary hover:bg-primary-dark text-white disabled:opacity-50 transition-colors"
              >
                <Play className="w-3 h-3" aria-hidden="true" />
                {resuming === s.host ? 'Resuming…' : 'Resume now'}
              </button>
            </li>
          ))}
        </ul>
      )}
      {error && (
        <div role="alert" className="mt-2 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{error}</div>
      )}
    </section>
  );
}
