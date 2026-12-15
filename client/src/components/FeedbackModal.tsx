import { useEffect, useRef, useState } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { ImagePlus, X } from 'lucide-react';
import { submitFeedback } from '../api';
import { safeHttpUrl } from './SafeLink';
import { SCREENSHOT_LIMITS, isAcceptedImage, prepareScreenshot } from '../lib/screenshot';

// The same limits the server enforces (server/src/feedback/limits.ts).
export const MESSAGE_MAX = 4000;
export const LINKS_MAX = 5;

const field = 'block w-full mt-1 bg-bg border border-border rounded-lg px-3 py-2 text-sm text-text focus:outline-none focus:border-primary';

interface Shot { key: number; name: string; data: string }

/**
 * The server's own refusals are written for users ("Please write a
 * message."); show those. Network failures and bare status codes (a proxy's
 * 413, say) get a plain message instead.
 */
function userMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : '';
  // TypeError: the network; SyntaxError: a non-JSON reply (a proxy's page).
  if (!msg || err instanceof TypeError || err instanceof SyntaxError || /^Request failed: /.test(msg) || msg === 'Session expired') {
    return 'Something went wrong sending your feedback. Please try again.';
  }
  return msg;
}

interface Props {
  onClose: () => void;
}

export default function FeedbackModal({ onClose }: Props) {
  const location = useLocation();
  const [message, setMessage] = useState('');
  const [links, setLinks] = useState<string[]>(['']);
  const [shots, setShots] = useState<Shot[]>([]);
  const [includePage, setIncludePage] = useState(true);
  const [busy, setBusy] = useState<null | 'images' | 'sending'>(null);
  const [error, setError] = useState<string | null>(null);
  const [sentId, setSentId] = useState<number | null>(null);
  const nextKey = useRef(0);
  const fileInput = useRef<HTMLInputElement>(null);
  const pressedOnBackdrop = useRef(false);

  // While sending, stay open: closing would hide whether it went through.
  const sending = busy === 'sending';
  useEffect(() => {
    if (sending) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [onClose, sending]);

  const chars = Array.from(message).length;
  const badLink = links.some(l => l.trim() !== '' && !safeHttpUrl(l));

  async function addFiles(files: Blob[], names: string[]) {
    setError(null);
    const room = SCREENSHOT_LIMITS.count - shots.length;
    if (files.length > room) {
      setError(`You can add up to ${SCREENSHOT_LIMITS.count} screenshots.`);
      files = files.slice(0, Math.max(0, room));
    }
    const accepted = files.filter(isAcceptedImage);
    if (accepted.length < files.length) setError('Screenshots must be PNG, JPEG or WebP images.');
    if (accepted.length === 0) return;
    setBusy('images');
    try {
      const prepared: Shot[] = [];
      for (const [i, f] of accepted.entries()) {
        prepared.push({ key: nextKey.current++, name: names[files.indexOf(f)] || `Screenshot ${i + 1}`, data: await prepareScreenshot(f) });
      }
      setShots(s => [...s, ...prepared].slice(0, SCREENSHOT_LIMITS.count));
    } catch (err) {
      console.error('feedback: could not prepare a screenshot', err);
      setError('That image could not be read. Try a different one.');
    } finally {
      setBusy(null);
    }
  }

  function onPaste(e: React.ClipboardEvent) {
    const images = Array.from(e.clipboardData.items)
      .filter(it => it.kind === 'file' && it.type.startsWith('image/'))
      .map(it => it.getAsFile())
      .filter((f): f is File => f !== null);
    // Text paste as usual. Copying from a spreadsheet or document also puts
    // a picture of the selection on the clipboard: when there's text, the
    // text is what was meant, so only image-only pastes add a screenshot.
    if (images.length === 0 || e.clipboardData.types.includes('text/plain')) return;
    e.preventDefault();
    void addFiles(images, images.map(() => 'Pasted image'));
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (busy) return;
    const text = message.trim();
    if (!text) { setError('Please write a message.'); return; }
    if (chars > MESSAGE_MAX) { setError(`Messages can be at most ${MESSAGE_MAX} characters.`); return; }
    if (badLink) { setError('Links must be ordinary web addresses starting with http:// or https://.'); return; }
    const body = {
      message: text,
      links: links.map(l => l.trim()).filter(Boolean),
      page_path: includePage ? location.pathname : null,
      screenshots: shots.map(s => s.data),
    };
    if (new Blob([JSON.stringify(body)]).size > SCREENSHOT_LIMITS.bodyMaxBytes) {
      setError('The screenshots are too large together. Remove one and try again.');
      return;
    }
    setBusy('sending');
    setError(null);
    try {
      const res = await submitFeedback(body);
      setSentId(res.id);
    } catch (err) {
      console.error('feedback: submit failed', err);
      setError(userMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div
      className="fixed inset-0 bg-black/50 flex items-center justify-center z-50 p-4"
      // Close only on a click that both starts and ends on the backdrop, so
      // selecting text and releasing outside the form keeps the draft.
      onMouseDown={e => { pressedOnBackdrop.current = e.target === e.currentTarget; }}
      onClick={e => { if (pressedOnBackdrop.current && e.target === e.currentTarget && !sending) onClose(); }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="feedback-title"
        className="bg-surface border border-border rounded-xl p-6 w-full max-w-lg max-h-[90vh] overflow-y-auto"
      >
        <div className="flex items-start justify-between mb-3">
          <h2 id="feedback-title" className="text-xl font-bold text-text">Send feedback</h2>
          <button type="button" onClick={onClose} disabled={sending} aria-label="Close" className="text-text-muted hover:text-text p-1 disabled:opacity-50">
            <X className="w-5 h-5" />
          </button>
        </div>

        {sentId !== null ? (
          <div>
            <p className="text-text mb-4">Thanks — feedback #{sentId} sent.</p>
            <p className="text-sm text-text-muted mb-4">
              You can follow it on <Link to="/feedback" onClick={onClose} className="text-primary hover:underline">My feedback</Link>.
            </p>
            <div className="flex justify-end">
              <button type="button" onClick={onClose} className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium">Done</button>
            </div>
          </div>
        ) : (
          <form onSubmit={submit} onPaste={onPaste}>
            <label className="block text-xs text-text-muted mb-1" htmlFor="feedback-message">
              What's working, what isn't, or what you'd like?
            </label>
            <textarea
              id="feedback-message"
              autoFocus
              rows={6}
              value={message}
              onChange={e => setMessage(e.target.value)}
              className={field}
            />
            <div className={`text-xs text-right mb-3 ${chars > MESSAGE_MAX ? 'text-danger' : 'text-text-muted'}`}>
              {chars} / {MESSAGE_MAX}
            </div>

            <fieldset className="mb-3">
              <legend className="text-xs text-text-muted">Links (optional)</legend>
              {links.map((l, i) => (
                <div key={i} className="flex gap-2 mt-1">
                  <input
                    type="url"
                    inputMode="url"
                    placeholder="https://"
                    aria-label={`Link ${i + 1}`}
                    value={l}
                    onChange={e => setLinks(ls => ls.map((x, j) => (j === i ? e.target.value : x)))}
                    className={`${field} mt-0`}
                  />
                  {links.length > 1 && (
                    <button type="button" aria-label={`Remove link ${i + 1}`} onClick={() => setLinks(ls => ls.filter((_, j) => j !== i))} className="text-text-muted hover:text-text px-1">
                      <X className="w-4 h-4" />
                    </button>
                  )}
                </div>
              ))}
              {links.length < LINKS_MAX && (
                <button type="button" onClick={() => setLinks(ls => [...ls, ''])} className="text-xs text-primary hover:underline mt-1">
                  Add another link
                </button>
              )}
            </fieldset>

            <div className="mb-3">
              <div className="text-xs text-text-muted mb-1">Screenshots (optional, up to {SCREENSHOT_LIMITS.count}; you can also paste one)</div>
              <ul className="flex flex-wrap gap-2 mb-1">
                {shots.map(s => (
                  <li key={s.key} className="flex items-center gap-1 bg-bg border border-border rounded-lg px-2 py-1 text-xs text-text">
                    <span className="max-w-[12rem] truncate">{s.name}</span>
                    <button type="button" aria-label={`Remove ${s.name}`} onClick={() => setShots(ss => ss.filter(x => x.key !== s.key))} className="text-text-muted hover:text-text">
                      <X className="w-3.5 h-3.5" />
                    </button>
                  </li>
                ))}
              </ul>
              {shots.length < SCREENSHOT_LIMITS.count && (
                <button type="button" onClick={() => fileInput.current?.click()} disabled={busy !== null} className="flex items-center gap-1 text-xs text-primary hover:underline disabled:opacity-50">
                  <ImagePlus className="w-4 h-4" />{busy === 'images' ? 'Adding…' : 'Add screenshot'}
                </button>
              )}
              <input
                ref={fileInput}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                hidden
                data-testid="feedback-file-input"
                onChange={e => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = '';
                  void addFiles(files, files.map(f => f.name));
                }}
              />
            </div>

            <label className="flex items-center gap-2 text-sm text-text mb-4">
              <input type="checkbox" checked={includePage} onChange={e => setIncludePage(e.target.checked)} />
              Include this page ({location.pathname})
            </label>

            {error && <div role="alert" className="text-xs text-danger bg-danger/10 rounded-lg px-3 py-2 mb-3">{error}</div>}

            <div className="flex justify-end gap-2">
              <button type="button" onClick={onClose} disabled={sending} className="disabled:opacity-50 px-4 py-2 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors">
                Cancel
              </button>
              <button type="submit" disabled={busy !== null} className="px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50">
                {busy === 'sending' ? 'Sending…' : 'Send'}
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
