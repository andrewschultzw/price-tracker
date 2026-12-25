import { useCallback, useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Loader2 } from 'lucide-react';
import { getLastManyLinks, getManyLinks, startManyLinks, stopManyLinks, type HttpError } from '../api';
import { AddModes } from '../components/AddModes';
import { LoadFailed } from '../components/LoadFailed';
import { useAuth } from '../context/AuthContext';
import { errorText } from '../lib/error-text';
import { countsText, isOpen, keep, LINKS_PER_GO, linksIn, linksLeft, newKey, readKept, RESULT_KEPT_MS } from '../lib/many-links';
import { formatMoney } from '../lib/money';
import type { ManyLinksGo, ManyLinksLine } from '../types';
import useTitle from '../useTitle';

/** How often to ask how far it is, and how often when nobody is looking. */
export const ASK_MS = 2_000;
export const ASK_HIDDEN_MS = 15_000;

const CARD = 'bg-surface border border-border rounded-xl p-4 sm:p-6';
const PRIMARY = 'px-4 py-2 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors aria-disabled:opacity-50';
const SECONDARY = 'px-4 py-2 border border-border text-text hover:bg-surface-hover rounded-lg text-sm font-medium transition-colors aria-disabled:opacity-50';

/**
 * `lost`: the server no longer knows this go, though some links had no answer.
 * It restarted, or ('old') it may as well have finished, as we last asked too
 * long ago.
 */
interface Shown { go: ManyLinksGo; lost: false | 'cut' | 'old' }

/**
 * Add several items from a list of links. The server does the reading
 * (server/src/many-links/goes.ts) and goes on when this page is closed; the
 * page asks how far it is, and finds it again on the way back.
 */
export default function SeveralLinks() {
  const user = useAuth().user!.id;
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [shown, setShown] = useState<Shown | null>(null);
  const [text, setText] = useState('');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The last start sent: the same links get the same number, in case only the answer was lost.
  const sent = useRef<{ key: string; links: string } | null>(null);
  // Set when a press swaps the form and the list, so the keyboard's place goes along.
  const [moved, setMoved] = useState(false);
  useTitle('Add several items');

  const show = useCallback((go: ManyLinksGo) => {
    keep({ user, go, at: Date.now() });
    setShown({ go, lost: false });
  }, [user]);
  /** The server doesn't know it any more: show what this tab last saw. */
  const lose = useCallback(() => {
    const { go, at = 0 } = readKept(user);
    if (go) setShown({ go, lost: Date.now() - at > RESULT_KEPT_MS ? 'old' : 'cut' });
    else setShown(was => was && { ...was, lost: 'cut' }); // this tab can't keep anything
  }, [user]);

  const load = useCallback(async () => {
    try {
      const { go } = await getLastManyLinks();
      const kept = readKept(user);
      if (go && go.key !== kept.dismissed) show(go);
      else if (kept.go && !kept.go.ended) lose();
      setLoadError(null);
      setLoaded(true);
    } catch (err) {
      setLoadError(errorText(err));
    }
  }, [user, show, lose]);
  useEffect(() => { void load(); }, [load]);

  async function start(links: string[]) {
    if (starting) return;
    setError(null);
    if (links.length === 0) return setError('Paste at least one link.');
    if (links.length > LINKS_PER_GO) return setError(`That's ${links.length} links. Paste at most ${LINKS_PER_GO} at a time.`);
    const before = readKept(user);
    const all = links.join('\n');
    if (sent.current?.links !== all) sent.current = { key: newKey(), links: all };
    const { key } = sent.current;
    setStarting(true);
    // Kept before it is sent: a reload now finds these links again, whatever came of them.
    keep({ user, go: { key, ended: null, lines: links.map(link => ({ link, state: 'waiting' })) }, at: Date.now() });
    try {
      const go = await startManyLinks(key, links);
      sent.current = null;
      setText('');
      setMoved(true);
      show(go);
    } catch (err) {
      const { status, code } = err as HttpError;
      const refused = status !== undefined && status < 500;
      if (refused) {
        sent.current = null;
        keep(before);
      }
      setError(errorText(err));
      // Started in another tab, or before a reload: show that one.
      if (code === 'running') {
        setMoved(true);
        await load();
      }
    } finally {
      setStarting(false);
    }
  }

  /** Put the list away, and start again with these links if there are any. */
  function again(links: string[]) {
    if (shown) keep({ user, dismissed: shown.go.key });
    setShown(null);
    setError(null);
    setMoved(true);
    if (links.length === 0) return;
    // In the form meanwhile, so they are still there if the start is refused.
    setText(links.join('\n'));
    void start(links);
  }

  return (
    <div className="max-w-2xl mx-auto">
      <h1 className="text-2xl font-bold mb-4">Add several items</h1>
      <AddModes />
      {error && <p role="alert" className="mb-4 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{error}</p>}
      {loadError ? (
        <LoadFailed what="your last links" reason={loadError} onRetry={load} />
      ) : !loaded ? (
        <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
      ) : shown ? (
        <Progress
          key={shown.go.key}
          {...shown}
          focus={moved}
          onGo={show}
          onLost={lose}
          onAgain={again}
        />
      ) : (
        <Paste text={text} onText={setText} busy={starting} focus={moved} onStart={() => void start(linksIn(text))} />
      )}
    </div>
  );
}

function Paste({ text, onText, busy, focus, onStart }: {
  text: string; onText: (text: string) => void; busy: boolean; focus: boolean; onStart: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { if (focus) field.current?.focus(); }, [focus]);
  const count = linksIn(text).length;

  return (
    <form onSubmit={e => { e.preventDefault(); onStart(); }} className={CARD}>
      <label htmlFor="many-links" className="block text-lg font-semibold mb-1">Links to the products</label>
      <p id="many-links-help" className="text-sm text-text-muted mb-3">
        One per line, up to {LINKS_PER_GO}. We open them one after the other, which can take a few minutes. You can
        close this page meanwhile.
      </p>
      <textarea
        id="many-links"
        ref={field}
        value={text}
        onChange={e => onText(e.target.value)}
        readOnly={busy}
        rows={8}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        aria-describedby="many-links-help"
        placeholder={'https://shop.example/lamp\nhttps://store.example/kettle'}
        className="block w-full bg-bg border border-border rounded-lg px-3 py-2 text-base sm:text-sm text-text placeholder-text-muted/50 focus:outline-none focus:border-primary"
      />
      <div className="mt-3 flex items-center gap-3">
        <button type="submit" aria-disabled={busy} className={PRIMARY}>{busy ? 'Starting…' : 'Add items'}</button>
        <span className={`text-sm ${count > LINKS_PER_GO ? 'text-danger' : 'text-text-muted'}`}>
          {count} {count === 1 ? 'link' : 'links'}
        </span>
      </div>
    </form>
  );
}

function Progress({ go, lost, focus, onGo, onLost, onAgain }: Shown & {
  focus: boolean; onGo: (go: ManyLinksGo) => void; onLost: () => void; onAgain: (links: string[]) => void;
}) {
  const { key, ended, lines } = go;
  const running = !ended && !lost;
  const [late, setLate] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { if (focus) heading.current?.focus(); }, [focus]);

  useEffect(() => {
    if (!running) return;
    let over = false;
    let asking = false;
    let timer: ReturnType<typeof setTimeout>;
    async function ask() {
      if (asking || over) return;
      asking = true;
      clearTimeout(timer);
      try {
        const now = await getManyLinks(key);
        if (over) return;
        setLate(false);
        onGo(now);
      } catch (err) {
        if (over) return;
        // Not there any more: the server restarted, or it ended long ago while this device slept.
        if ((err as HttpError).status === 404) return onLost();
        // Null: signed out, and the page is on its way to sign in.
        if (errorText(err) === null) return;
        setLate(true);
      } finally {
        asking = false;
      }
      if (!over) timer = setTimeout(ask, document.hidden ? ASK_HIDDEN_MS : ASK_MS);
    }
    const onVisible = () => { if (!document.hidden) void ask(); };
    timer = setTimeout(ask, ASK_MS);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      over = true;
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [key, running, onGo, onLost]);

  // The Stop button goes when it is over: on to the heading, unless they have gone elsewhere since.
  useEffect(() => {
    if (!running && stopping && document.activeElement === document.body) heading.current?.focus();
  }, [running, stopping]);

  async function stop() {
    if (stopping) return;
    setStopping(true);
    setError(null);
    try {
      onGo(await stopManyLinks(key));
    } catch (err) {
      if ((err as HttpError).status === 404) return onLost();
      const reason = errorText(err);
      if (reason) setError(`Couldn't stop it. ${reason}`);
      setStopping(false);
    }
  }

  const done = lines.filter(l => !isOpen(l)).length;
  const left = linksLeft(go);
  const title = lost === 'old' ? "We don't have the result any more"
    : lost ? 'This was interrupted'
    : !ended ? `${done} of ${lines.length} done`
      : ended === 'done' ? 'All done' : ended === 'stopped' ? 'Stopped' : 'This ended early';

  return (
    <section className={CARD}>
      <h2 ref={heading} tabIndex={-1} className="flex items-center gap-2 text-lg font-semibold focus:outline-none">
        {running && <Loader2 className="w-5 h-5 text-primary animate-spin" aria-hidden="true" />}
        {title}
      </h2>
      {/* Read out once when it starts and once when it is over, not for every link. */}
      <p role="status" className="sr-only">{running ? 'Adding your items.' : `${title}. ${countsText(lines)}.`}</p>
      <p className="mt-1 text-sm text-text-muted">
        {running && (stopping
          ? 'Stopping after the link we have open now.'
          : 'You can close this page. The result stays here for an hour after it ends.')}
        {!running && `${countsText(lines)}.`}
        {lost && " What was added stays in your list. Add the rest again: an item you have by now isn't added twice."}
        {ended === 'account' && " Your account can't add items right now."}
      </p>
      {lines.some(l => l.state === 'added' || l.state === 'added_later') && (
        <p className="mt-1 text-sm text-text-muted">
          No target price is set, and we look for the price of a new one. Open an item to change either.
        </p>
      )}
      {late && running && (
        <p role="alert" className="mt-3 text-sm text-warning bg-warning/10 rounded-lg px-3 py-2">
          We can't reach the server right now. We keep trying.
        </p>
      )}
      {error && <p role="alert" className="mt-3 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">{error}</p>}
      <ul className="mt-3 divide-y divide-border">
        {/* A pasted list keeps its order and length, and may hold a link twice. */}
        {lines.map((line, i) => <Row key={i} line={line} lost={lost !== false} />)}
      </ul>
      <div className="mt-4 flex flex-wrap gap-2">
        {running && <button type="button" onClick={stop} aria-disabled={stopping} className={SECONDARY}>Stop</button>}
        {!running && left.length > 0 && ended !== 'account' && (
          <button type="button" onClick={() => onAgain(left)} className={PRIMARY}>
            Add the other {left.length === 1 ? 'link' : `${left.length} links`}
          </button>
        )}
        {!running && (
          <button type="button" onClick={() => onAgain([])} className={left.length > 0 ? SECONDARY : PRIMARY}>Add more links</button>
        )}
      </div>
    </section>
  );
}

function Row({ line, lost }: { line: ManyLinksLine; lost: boolean }) {
  const { text, tone } = lost && isOpen(line) ? { text: 'No answer', tone: 'text-warning' } : says(line);
  return (
    <li className="py-3">
      {line.name && (line.tracker_id ? (
        <Link to={`/tracker/${line.tracker_id}`} className="font-medium text-text hover:text-primary no-underline break-words">
          {line.name}
        </Link>
      ) : <span className="font-medium break-words">{line.name}</span>)}
      <p className={`${line.name ? 'text-xs text-text-muted' : 'text-sm'} truncate`} title={line.link}>{line.link}</p>
      <p className={`text-sm ${tone}`}>
        {text}
        {line.state === 'unread' && (
          <>
            {' '}
            <Link to={`/add?${new URLSearchParams({ url: line.link })}`} className="text-primary hover:underline">Add it by itself</Link>
          </>
        )}
      </p>
    </li>
  );
}

const MUTED = 'text-text-muted';

function says(line: ManyLinksLine): { text: string; tone: string } {
  switch (line.state) {
    case 'waiting': return { text: 'Waiting', tone: MUTED };
    case 'turn': return { text: 'Next. Waiting until we can open this store.', tone: MUTED };
    case 'reading': return { text: 'Reading the page…', tone: 'text-primary' };
    case 'added': return {
      text: line.price != null ? `Added at ${formatMoney(line.price, line.currency)}` : 'Added. Out of stock right now.',
      tone: 'text-success',
    };
    case 'added_later': return { text: 'Added. The first price comes later.', tone: 'text-success' };
    case 'there': return { text: 'You have this item already.', tone: MUTED };
    case 'twice': return { text: 'This link is in your list twice.', tone: MUTED };
    case 'not_link': return { text: "This isn't a link. It should start with https://.", tone: 'text-warning' };
    case 'too_long': return { text: 'This link is too long.', tone: 'text-warning' };
    case 'not_allowed': return { text: "We can't check this address.", tone: 'text-warning' };
    case 'blocked': return { text: "This store doesn't let us read its prices.", tone: 'text-warning' };
    case 'slow_limit': return { text: 'We read this store slowly, a few new items a day. Add this one tomorrow.', tone: 'text-warning' };
    case 'unread': return { text: `Couldn't read this page.${line.why ? ` ${line.why}` : ''}`, tone: 'text-warning' };
    case 'not_done': return { text: 'Not added.', tone: MUTED };
  }
}
