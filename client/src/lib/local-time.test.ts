import { describe, it, expect } from 'vitest'
import { formatSqliteUtcLocal, localizeTimes } from './local-time'

const NOW = new Date('2026-01-02T14:00:00Z')
const NY = { locale: 'en-US', timeZone: 'America/New_York', now: NOW }

describe('localizeTimes', () => {
  it("shows an embedded instant in the viewer's time zone (not UTC)", () => {
    expect(localizeTimes("Shopify is limiting our checks right now; we'll retry after 2026-01-02T15:42:00Z.", NY))
      .toBe("Shopify is limiting our checks right now; we'll retry after 10:42 AM.")
  })

  it('uses the given locale and zone (another viewer, another clock)', () => {
    expect(localizeTimes('after 2026-01-02T15:42:00Z', { locale: 'en-GB', timeZone: 'Europe/London', now: NOW }))
      .toBe('after 15:42')
  })

  it("adds the date when the instant isn't on the viewer's today (a note read days later)", () => {
    expect(localizeTimes('after 2026-01-02T15:42:00Z', { ...NY, now: new Date('2026-01-05T14:00:00Z') }))
      .toBe('after Jan 2, 10:42 AM')
  })

  it('"today" is the viewer\'s local day, not UTC\'s', () => {
    // 03:30 UTC on Jan 3 is still Jan 2 in New York, as is 10:42 AM Jan 2.
    expect(localizeTimes('after 2026-01-02T15:42:00Z', { ...NY, now: new Date('2026-01-03T03:30:00Z') }))
      .toBe('after 10:42 AM')
  })

  it('leaves text without instants alone, including instants inside URLs', () => {
    for (const text of [
      'HTTP 404 from https://shop.example/products/2026-01-02',
      'Failed to load https://shop.example/p?since=2026-01-02T15:42:00Z: timeout',
      'Failed to load https://shop.example/feed/2026-01-02T15:42:00Z',
    ]) {
      expect(localizeTimes(text, NY)).toBe(text)
    }
  })
})

describe('formatSqliteUtcLocal', () => {
  it('reads a SQLite UTC timestamp as UTC and shows local date and time', () => {
    expect(formatSqliteUtcLocal('2026-01-02 15:42:00', NY)).toBe('Jan 2, 10:42 AM')
  })

  it('returns unparseable input unchanged', () => {
    expect(formatSqliteUtcLocal('soon', NY)).toBe('soon')
  })
})
