import { useEffect, useState } from 'react';
import { Sparkles, X } from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import { getLatestRelease, getSettings, updateSettings, type LatestRelease } from '../api';

/** Builds without a real release: never announced. */
const UNANNOUNCED = new Set(['dev', 'unknown']);

/**
 * "What's new in vX": the latest release's notes, shown once per user until
 * dismissed (the dismissal is stored in the user's settings, so it holds on
 * every device). Signed-in users only. Inline at the top of the page, so it
 * never covers content or the Feedback button. Notes are rendered as text.
 */
export default function WhatsNewCard() {
  const { user } = useAuth();
  const userId = user?.id;
  // What was decided once the fetches came back: the release to announce, or
  // null for nothing. Tagged with the user it was decided for, so a different
  // sign-in never sees it.
  const [decided, setDecided] = useState<{ userId: number; release: LatestRelease | null } | null>(null);

  useEffect(() => {
    if (userId === undefined) return;
    let cancelled = false;
    Promise.all([getLatestRelease(), getSettings()])
      .then(([latest, settings]) => {
        if (cancelled) return;
        const show = latest.notes.length > 0
          && !UNANNOUNCED.has(latest.version)
          && settings.last_seen_release !== latest.version;
        setDecided({ userId, release: show ? latest : null });
      })
      .catch(err => {
        // Nothing to show the user: the card is a nice-to-have.
        console.error("Failed to load What's new", err);
      });
    return () => { cancelled = true; };
  }, [userId]);

  if (userId === undefined || decided?.userId !== userId) return null;
  // Decided on nothing: an invisible marker, so tests can tell "hidden" from "not loaded yet".
  if (!decided.release) return <span hidden data-testid="whats-new-decided" />;
  const { release } = decided;

  const dismiss = () => {
    setDecided({ userId, release: null });
    updateSettings({ last_seen_release: release.version }).catch(err => {
      console.error("Failed to save What's new dismissal", { version: release.version, err });
    });
  };

  return (
    <section
      aria-labelledby="whats-new-title"
      className="bg-primary/10 border border-primary/40 text-text rounded-xl px-4 py-3 mb-6"
    >
      <div className="flex items-start justify-between gap-3">
        <h2 id="whats-new-title" className="text-sm font-semibold flex items-center gap-2">
          <Sparkles className="w-4 h-4 text-primary flex-shrink-0" />
          What's new in {release.version}
        </h2>
        <button
          type="button"
          onClick={dismiss}
          aria-label="Dismiss What's new"
          className="p-1 -m-1 rounded text-text-muted hover:text-text hover:bg-surface-hover transition-colors flex-shrink-0"
        >
          <X className="w-4 h-4" />
        </button>
      </div>
      <ul className="mt-2 space-y-1 text-sm list-disc pl-5">
        {release.notes.map((note, i) => <li key={i} className="break-words">{note}</li>)}
      </ul>
    </section>
  );
}
