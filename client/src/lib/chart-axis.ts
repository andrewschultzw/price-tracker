const HOUR = 3600000
const DAY = 24 * HOUR
const TICKS = 6

/** SQLite's "2026-01-02 14:00:00" is UTC. */
export function readingTime(scrapedAt: string): number {
  return Date.parse(/Z$|[+-]\d\d:\d\d$/.test(scrapedAt) ? scrapedAt : `${scrapedAt.replace(' ', 'T')}Z`)
}

export interface TimeAxis {
  domain: [number, number]
  ticks: number[]
  label: (t: number) => string
}

/**
 * The bottom of the chart: a real time line, so a week looks like a week
 * however many readings it holds. Marks fall on local midnights (hours when
 * it covers less than two days, with the date from one day on), and name the year once the chart covers most of one.
 */
export function timeAxis(from: number, to: number): TimeAxis {
  const span = to - from
  // One reading, or several at once: room either side of it.
  if (span <= 0) {
    return { domain: [from - DAY / 2, from + DAY / 2], ticks: [from], label: t => day(t) }
  }
  if (span < 2 * DAY) {
    // From a full day on, an hour alone could mean either day. The date takes
    // room, so fewer marks.
    const dated = span >= DAY
    const step = Math.max(1, Math.ceil(span / HOUR / (dated ? 3 : TICKS)))
    const at = new Date(from)
    at.setMinutes(0, 0, 0)
    const ticks: number[] = []
    for (at.setHours(at.getHours() + 1); at.getTime() <= to; at.setHours(at.getHours() + step)) ticks.push(at.getTime())
    return {
      domain: [from, to],
      ticks: ticks.length ? ticks : [from],
      label: t => new Date(t).toLocaleString('en-US', {
        ...(dated ? { month: 'short', day: 'numeric' } : {}), hour: 'numeric', ...(ticks.length ? {} : { minute: '2-digit' }),
      }),
    }
  }
  const step = Math.max(1, Math.ceil(span / DAY / TICKS))
  const at = new Date(from)
  at.setHours(0, 0, 0, 0)
  const ticks: number[] = []
  for (at.setDate(at.getDate() + 1); at.getTime() <= to; at.setDate(at.getDate() + step)) ticks.push(at.getTime())
  return { domain: [from, to], ticks, label: span > 300 * DAY ? monthAndYear : day }
}

function day(t: number): string {
  return new Date(t).toLocaleDateString('en-US', { month: 'short', day: 'numeric' })
}

function monthAndYear(t: number): string {
  return new Date(t).toLocaleDateString('en-US', { month: 'short', year: 'numeric' })
}
