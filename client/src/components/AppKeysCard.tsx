import { useEffect, useRef, useState } from 'react';
import { Copy, KeyRound } from 'lucide-react';
import { createAppKey, listAppKeys, revokeAppKey, type AppKeySummary } from '../api';
import { errorText } from '../lib/error-text';
import { LoadFailed } from './LoadFailed';

/** The server's limit (server/src/app-keys/keys.ts). */
const NAME_MAX = 40;

const day = (iso: string) => new Date(iso).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
const works = (k: AppKeySummary) => k.revoked_at === null && Date.parse(k.expires_at) > Date.now();

/** Settings: the keys another app adds items with. A new key is shown once and kept nowhere but here. */
export function AppKeysCard() {
  // Null until they have loaded.
  const [keys, setKeys] = useState<AppKeySummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [made, setMade] = useState<{ id: number; key: string } | null>(null);
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  async function load() {
    try {
      setKeys(await listAppKeys());
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }
  useEffect(() => { void load(); }, []);

  async function make(e: React.FormEvent) {
    e.preventDefault();
    // The one on screen is shown nowhere else: it goes with Done only.
    if (busy || made || !name.trim()) return;
    setBusy(true);
    setError(null);
    setCopied(null);
    try {
      const { key, ...summary } = await createAppKey(name.trim());
      setMade({ id: summary.id, key });
      setName('');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
    // Also after a refusal: another tab may have made or removed one.
    await load();
  }

  async function remove(k: AppKeySummary) {
    if (busy) return;
    if (!confirm(`Remove the key "${k.name}"? The other app can't add items any more, and can't undo the ones it added. Those items stay. The key can't be turned on again.`)) return;
    setBusy(true);
    setError(null);
    try {
      await revokeAppKey(k.id);
      // Right away, whether or not the list loads below.
      setKeys(all => all?.map(one => (one.id === k.id ? { ...one, revoked_at: new Date().toISOString() } : one)) ?? all);
      // Its button goes: on to the heading.
      heading.current?.focus();
      if (made?.id === k.id) setMade(null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
    await load();
  }

  async function copy() {
    if (!made) return;
    try {
      await navigator.clipboard.writeText(made.key);
      setCopied('yes');
    } catch (err) {
      console.error('Failed to copy the app key', err);
      setCopied('failed');
    }
  }

  return (
    <section aria-labelledby="app-keys" className="bg-surface border border-border rounded-lg p-4">
      <h2 id="app-keys" ref={heading} tabIndex={-1} className="focus:outline-none flex items-center gap-2 text-lg font-semibold mb-1">
        <KeyRound className="w-5 h-5" /> App keys
      </h2>
      <p className="text-sm text-text-muted mb-4">
        Another app can add items here with an app key. It can only see and undo the items it added.
        Those items are private: they never show on public pages.
      </p>

      {made && (
        <div role="status" className="border border-warning/40 bg-warning/10 rounded-lg p-3 mb-4">
          <p className="text-sm font-medium mb-2">Copy your new key now. You won't see it again.</p>
          <code className="block bg-bg border border-border rounded p-2 text-xs break-all mb-3">{made.key}</code>
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={copy} className="text-sm bg-primary hover:bg-primary-dark text-white px-3 py-1.5 rounded flex items-center gap-1">
              <Copy className="w-3 h-3" /> Copy
            </button>
            <button
              type="button"
              onClick={() => { setMade(null); setCopied(null); field.current?.focus(); }}
              className="text-sm px-3 py-1.5 text-text-muted hover:text-text"
            >
              Done
            </button>
            {copied === 'yes' && <span className="text-sm text-success">Copied.</span>}
            {copied === 'failed' && <span className="text-sm text-danger">Couldn't copy it. Select the key and copy it yourself.</span>}
          </div>
        </div>
      )}

      {loadError && <LoadFailed compact what="your app keys" reason={loadError} onRetry={load} />}
      {keys === null ? (!loadError && <p className="text-text-muted text-sm">Loading...</p>) : keys.length === 0 ? (
        <p className="text-text-muted text-sm">No app keys yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {keys.map(k => (
            <li key={k.id} className="py-2 flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <div className={`font-medium break-words ${works(k) ? '' : 'text-text-muted'}`}>{k.name}</div>
                <div className="text-text-muted text-xs flex flex-wrap gap-x-3">
                  <code>{k.prefix}…</code>
                  <span>{k.last_used_at ? `last used ${day(k.last_used_at)}` : 'never used'}</span>
                  {k.revoked_at ? <span className="text-danger">removed</span>
                    : works(k) ? <span>works until {day(k.expires_at)}</span>
                    : <span className="text-danger">ended {day(k.expires_at)}</span>}
                </div>
              </div>
              {works(k) && (
                <button type="button" onClick={() => remove(k)} aria-label={`Remove ${k.name}`} className="text-text-muted hover:text-danger text-sm px-2 py-1">
                  Remove
                </button>
              )}
            </li>
          ))}
        </ul>
      )}

      <form onSubmit={make} className="flex flex-wrap items-end gap-2 mt-4">
        <label className="text-xs text-text-muted flex-1 min-w-48">
          Name of the other app
          <input
            ref={field}
            value={name}
            maxLength={NAME_MAX}
            onChange={e => setName(e.target.value)}
            placeholder="e.g. Shopping list"
            className="block mt-1 w-full bg-bg border border-border rounded px-2 py-1.5 text-sm text-text"
          />
        </label>
        <button type="submit" disabled={busy || made !== null || !name.trim()} className="text-sm bg-primary hover:bg-primary-dark text-white px-3 py-2 rounded disabled:opacity-50">
          Make app key
        </button>
      </form>
      {error && <p role="alert" className="text-danger text-sm mt-2">{error}</p>}
    </section>
  );
}
