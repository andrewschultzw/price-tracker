import type { ProblemKind, StoreProblem } from '../types'

// The words for a store that can't be read. What is a problem, whether it
// needs its owner and when we look again are the server's (db/problems.ts).

/** 'link': paste a new link for the store. 'add': another store, where several fail. */
export type ProblemAction = 'link' | 'add' | 'try' | 'stop'

const BLOCKED = "This store doesn't let us read its prices."
const SLOW = "We couldn't load this page."
const CHECK_LINK = 'Check that the link opens the product.'

/** What happened, and what helps, once it is up to the owner. */
const NEEDS_YOU: Record<ProblemKind | 'left_shop', [what: string, todo: string]> = {
  listing_gone: ['This page is gone from the store.', 'Paste a new link if it moved.'],
  no_price: ["We can't find a price on this page.", CHECK_LINK],
  blocked: [BLOCKED, 'Try the same product at another store.'],
  captcha: [BLOCKED, 'Try the same product at another store.'],
  not_allowed: ["We can't check this address.", "Paste a link to the product's page in a store."],
  left_shop: ["This link led to another shop, so we didn't read it.", "Paste the link of the product's page at its shop."],
  timeout: ["We still can't load this page.", CHECK_LINK],
  network: ["We still can't load this page.", CHECK_LINK],
  internal: ["We still can't check this page. The fault is on our side.", ''],
  unknown: ["We can't check this page.", CHECK_LINK],
}

/** The same while waiting may still fix it. */
const PASSING: Record<ProblemKind | 'left_shop', string> = {
  listing_gone: 'The store said this page is gone.',
  no_price: 'We found no price on this page last time.',
  blocked: 'This store turned us away last time.',
  captcha: "This store asked us to prove we're not a robot.",
  not_allowed: "We can't check this address.",
  left_shop: 'This link led to another shop last time.',
  timeout: SLOW,
  network: SLOW,
  internal: 'Something went wrong on our side.',
  unknown: "We couldn't check this page.",
}

const wordsFor = (p: StoreProblem): ProblemKind | 'left_shop' => (p.left_shop ? 'left_shop' : p.kind)

/** "today at 3:42 PM", "tomorrow at 9:05 AM", "on Sat, Jan 3 at 9:05 AM", or "soon" once it is due. */
export function whenText(iso: string, now: Date = new Date(), opts: { locale?: string; timeZone?: string } = {}): string {
  const at = new Date(iso)
  if (at.getTime() - now.getTime() < 60_000) return 'soon'
  const { locale, timeZone } = opts
  const day = (d: Date) => d.toLocaleDateString('en-CA', { timeZone })
  const time = at.toLocaleTimeString(locale, { hour: 'numeric', minute: '2-digit', timeZone })
  if (day(at) === day(now)) return `today at ${time}`
  // The next calendar day, whatever the clocks do in between.
  const next = new Date(`${day(now)}T12:00:00Z`)
  next.setUTCDate(next.getUTCDate() + 1)
  if (day(at) === next.toISOString().slice(0, 10)) return `tomorrow at ${time}`
  return `on ${at.toLocaleDateString(locale, { weekday: 'short', month: 'short', day: 'numeric', timeZone })} at ${time}`
}

/** When we look again; '' when we don't, and no time when it isn't known. */
export function nextCheckText(p: StoreProblem): string {
  // Looking again won't make an address allowed.
  if (!p.retries || p.kind === 'not_allowed') return ''
  if (!p.next_check_at) return "We'll keep trying."
  return `We'll ${p.needs_you ? 'look' : 'try'} again ${whenText(p.next_check_at)}.`
}

/** What happened, in a few words, for the dashboard card. */
export function problemShort(p: StoreProblem): string {
  return p.needs_you ? NEEDS_YOU[wordsFor(p)][0] : `${PASSING[wordsFor(p)]} We'll try again.`
}

/** What happened, what helps and when we look again. */
export function problemText(p: StoreProblem): string {
  const parts = p.needs_you ? NEEDS_YOU[wordsFor(p)] : [PASSING[wordsFor(p)]]
  return [...parts, nextCheckText(p), p.needs_you ? '' : 'Nothing for you to do.'].filter(Boolean).join(' ')
}

/** The same for an item whose stores each say why below. `needsYou`: any of them asks for something. */
export function storesProblemText(p: StoreProblem, everyStore: boolean, needsYou: boolean): string {
  return [
    everyStore ? "None of this item's stores can be read right now." : "The stores this item's price comes from can't be read right now.",
    // Of all its stores, so whatever this one's kind.
    nextCheckText({ ...p, kind: 'unknown' }),
    needsYou ? 'What to do is next to each store, below.' : 'Nothing for you to do.',
  ].filter(Boolean).join(' ')
}

/** What to offer for a store, the most useful first. */
export function problemActions(p: StoreProblem): ProblemAction[] {
  if (!p.needs_you) return ['try']
  if (p.kind === 'not_allowed') return ['link', 'stop']
  // Trying again rarely gets past a store that turns us away.
  if (p.kind === 'blocked' || p.kind === 'captcha') return ['link', 'stop', 'try']
  return ['link', 'try', 'stop']
}
