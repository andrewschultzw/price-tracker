import { describe, expect, it } from 'vitest'
import type { ProblemKind, StoreProblem } from '../types'
import { nextCheckText, problemActions, problemShort, problemText, storesProblemText, whenText } from './problem'

const KINDS: ProblemKind[] = ['listing_gone', 'no_price', 'blocked', 'captcha', 'not_allowed', 'timeout', 'network', 'internal', 'unknown']
const p = (kind: ProblemKind, more: Partial<StoreProblem> = {}): StoreProblem =>
  ({ kind, needs_you: true, retries: true, next_check_at: null, ...more })
const left = p('no_price', { left_shop: true })
const all = [...KINDS.map(k => p(k)), left].flatMap(one => [one, { ...one, needs_you: false }])

describe('the words for a store that cannot be read', () => {
  it('never use our own terms', () => {
    for (const one of all) {
      expect(`${problemText(one)} ${problemShort(one)}`).not.toMatch(/dormant|scrape|backoff|captcha|undefined/i)
    }
  })

  it('say it when a link led to another shop', () => {
    expect(problemText(left)).toMatch(/^This link led to another shop, so we didn't read it\. Paste the link/)
    expect(problemShort({ ...left, needs_you: false })).toMatch(/^This link led to another shop last time\./)
    expect(problemActions(left)[0]).toBe('link')
  })

  it('ask nothing while waiting may fix it', () => {
    for (const kind of KINDS) {
      expect(problemText(p(kind, { needs_you: false }))).toMatch(/Nothing for you to do\.$/)
      expect(problemActions(p(kind, { needs_you: false }))).toEqual(['try'])
    }
  })

  it('offer a new link first, and trying again last where a store turns us away', () => {
    expect(problemActions(p('blocked', { retries: false }))).toEqual(['link', 'stop', 'try'])
    expect(problemActions(p('captcha'))).toEqual(['link', 'stop', 'try'])
    expect(problemActions(p('listing_gone'))).toEqual(['link', 'try', 'stop'])
    expect(problemActions(p('not_allowed'))).toEqual(['link', 'stop'])
  })
})

describe('when we look again', () => {
  const now = new Date('2026-01-02T15:00:00Z')
  const NY = { locale: 'en-US', timeZone: 'America/New_York' }

  it("says the day and time, on the viewer's clock", () => {
    expect(whenText('2026-01-02T20:42:00Z', now, NY)).toBe('today at 3:42 PM')
    // Already the 4th in UTC, still tomorrow in New York.
    expect(whenText('2026-01-04T02:05:00Z', now, NY)).toBe('tomorrow at 9:05 PM')
    expect(whenText('2026-01-05T14:05:00Z', now, NY)).toBe('on Mon, Jan 5 at 9:05 AM')
    expect(whenText('2026-01-02T14:59:00Z', now, NY)).toBe('soon')
  })

  it('promises no time it does not have, and nothing where we never look again', () => {
    expect(nextCheckText(p('timeout'))).toBe("We'll keep trying.")
    expect(nextCheckText(p('blocked', { retries: false }))).toBe('')
    expect(problemText(p('blocked', { retries: false }))).toBe("This store doesn't let us read its prices. Try the same product at another store.")
    // One store is never retried, another is: the known time is still said.
    const some = p('not_allowed', { next_check_at: new Date(Date.now() + 3 * 86_400_000).toISOString() })
    expect(storesProblemText(some, true, true)).toMatch(/We'll look again on .+ at .+\./)
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString()
    expect(nextCheckText(p('no_price', { next_check_at: soon }))).toMatch(/^We'll look again on .+ at .+\.$/)
  })
})
