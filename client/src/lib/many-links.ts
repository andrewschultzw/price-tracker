import type { ManyLinksGo, ManyLinksLine, ManyLinksState } from '../types';

/** The server's limit (server/src/many-links/goes.ts LINKS_PER_GO). */
export const LINKS_PER_GO = 20;

/** How long the server keeps the result once it is over (KEEP_ENDED_MS there). */
export const RESULT_KEPT_MS = 60 * 60 * 1000;

/** The pasted links: one per line, empty lines left out. */
export const linksIn = (text: string): string[] => text.split(/\r?\n/).map(l => l.trim()).filter(l => l !== '');

const OPEN: readonly ManyLinksState[] = ['waiting', 'turn', 'reading'];
/** No answer for this link yet. */
export const isOpen = (line: ManyLinksLine): boolean => OPEN.includes(line.state);

/** The links that were never dealt with, to offer again. */
export const linksLeft = (go: ManyLinksGo): string[] =>
  go.lines.filter(l => isOpen(l) || l.state === 'not_done').map(l => l.link);

/** "3 added, 1 you have already, 2 not added". */
export function countsText(lines: ManyLinksLine[]): string {
  const added = lines.filter(l => l.state === 'added' || l.state === 'added_later').length;
  const there = lines.filter(l => l.state === 'there').length;
  const open = lines.filter(isOpen).length;
  const not = lines.length - added - there - open;
  return [
    `${added} added`,
    there > 0 && `${there} you have already`,
    not > 0 && `${not} not added`,
    open > 0 && `${open} without an answer`,
  ].filter(Boolean).join(', ');
}

/** A number for one start, so that sending it again isn't a second one. (randomUUID needs https.) */
export function newKey(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * What this tab last knew: the server keeps a go in memory only, so after a
 * restart this is all there is to say which links had no answer.
 */
export interface KeptGo {
  user: number;
  /** The last go seen, or asked for. */
  go?: ManyLinksGo;
  /** When that was. */
  at?: number;
  /** A finished one its user has put away. */
  dismissed?: string;
}

const STORE = 'many-links';

export function readKept(user: number): KeptGo {
  try {
    const kept = JSON.parse(sessionStorage.getItem(STORE) ?? 'null') as KeptGo | null;
    // Another user's links in the same tab are not this one's.
    if (kept?.user === user) return kept;
  } catch (err) {
    console.error('Could not read the last links', err);
  }
  return { user };
}

export function keep(kept: KeptGo): void {
  try {
    sessionStorage.setItem(STORE, JSON.stringify(kept));
  } catch (err) {
    // Storage full or off: only the offer after a restart is lost.
    console.error('Could not keep the last links', err);
  }
}
