import { useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { addTag, removeTag } from '../api';
import { errorText } from '../lib/error-text';

/** The server's limits (server/src/db/tags.ts). */
const TAG_MAX_LENGTH = 30;
const TAGS_PER_ITEM = 10;

/** An item's own tags, on its page: each can be taken off, and more added. Only its owner sees them. */
export function ItemTags({ trackerId, tags, onChanged }: {
  trackerId: number;
  tags: string[];
  onChanged: (tags: string[]) => void;
}) {
  const [adding, setAdding] = useState(false);
  // Escape closed the field: the button it came from gets the keyboard back.
  const [closed, setClosed] = useState(false);
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [said, setSaid] = useState('');
  const row = useRef<HTMLDivElement>(null);

  // Nothing is disabled meanwhile: that would drop the keyboard's place on the page.
  async function change(call: () => Promise<{ tags: string[] }>, done: string, failed: string): Promise<string[] | null> {
    if (busy) return null;
    setBusy(true);
    setError(null);
    setSaid('');
    try {
      const now = (await call()).tags;
      onChanged(now);
      setSaid(done);
      return now;
    } catch (e) {
      const reason = errorText(e);
      if (reason) setError(`${failed} ${reason}`);
      return null;
    } finally {
      setBusy(false);
    }
  }

  async function add(e: React.FormEvent) {
    e.preventDefault();
    const tag = typed.trim();
    if (tag === '') return;
    const field = document.activeElement;
    const now = await change(() => addTag(trackerId, tag), `Added ${tag}.`, "Couldn't add the tag.");
    if (!now) return;
    setTyped('');
    if (now.length < TAGS_PER_ITEM) return;
    setAdding(false);
    // The last one allowed takes the form away: on to the row, as below.
    if ([field, document.body].includes(document.activeElement)) row.current?.focus();
  }

  async function remove(tag: string, button: HTMLElement) {
    const done = await change(async () => {
      const now = await removeTag(trackerId, tag);
      if (now.tags.includes(tag)) throw new Error('Reload the page and try again.');
      return now;
    }, `Removed ${tag}.`, "Couldn't remove the tag.");
    // The button goes with its tag: on to the row, unless they have gone elsewhere since.
    if (done && [button, document.body].includes(document.activeElement as HTMLElement)) row.current?.focus();
  }

  const full = tags.length >= TAGS_PER_ITEM;
  return (
    <div ref={row} role="group" aria-label="Tags" tabIndex={-1} className="mt-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        {tags.map(tag => (
          <span key={tag} className="inline-flex items-center gap-1 max-w-full bg-surface-hover text-text rounded-full pl-2.5 pr-1 py-0.5">
            <span className="min-w-0 break-words">{tag}</span>
            <button
              type="button"
              onClick={e => remove(tag, e.currentTarget)}
              aria-label={`Remove tag ${tag}`}
              className="p-1 rounded-full text-text-muted hover:text-danger flex-shrink-0"
            >
              <X className="w-3 h-3" />
            </button>
          </span>
        ))}
        {full ? (
          <span className="text-text-muted">That's the most tags an item can have.</span>
        ) : adding ? (
          <form onSubmit={add} className="flex items-center gap-2">
            <input
              autoFocus
              value={typed}
              onChange={e => setTyped(e.target.value)}
              onKeyDown={e => {
                // Not one that only ends a composition (Japanese, say), nor while a tag is on its way.
                if (e.key !== 'Escape' || e.nativeEvent.isComposing || busy) return;
                setAdding(false);
                setClosed(true);
                setTyped('');
                setError(null);
              }}
              maxLength={TAG_MAX_LENGTH}
              readOnly={busy}
              aria-label="New tag"
              placeholder="Garden, gifts…"
              className="w-36 bg-bg border border-border rounded-lg px-2 py-1 text-base sm:text-xs text-text focus:outline-none focus:border-primary"
            />
            <button type="submit" className="px-2 py-1 rounded-lg bg-primary hover:bg-primary-dark text-white font-medium">Add</button>
          </form>
        ) : (
          <button
            type="button"
            autoFocus={closed}
            onClick={() => { setAdding(true); setClosed(false); }}
            className="inline-flex items-center gap-1 px-2 py-1 rounded border border-border text-text-muted hover:border-primary"
          >
            <Plus className="w-3 h-3" /> Add tag
          </button>
        )}
      </div>
      <p role="status" className="sr-only">{said}</p>
      {error && <p role="alert" className="mt-2 text-sm text-danger">{error}</p>}
    </div>
  );
}
