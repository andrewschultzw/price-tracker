import { describe, it, expect } from 'vitest'
import { countByFailureKind } from './failure-kind'
import type { Tracker } from '../types'

const t = (id: number, failure_kind: Tracker['failure_kind']): Tracker =>
  ({ id, failure_kind } as Tracker)

describe('countByFailureKind', () => {
  it('groups trackers by cause in display order', () => {
    const groups = countByFailureKind([
      t(1, 'no_price'), t(2, 'listing_gone'), t(3, 'no_price'), t(4, 'timeout'),
    ])
    expect(groups).toEqual([
      { kind: 'listing_gone', label: 'Page gone', count: 1 },
      { kind: 'no_price', label: 'No price found', count: 2 },
      { kind: 'timeout', label: 'Page too slow', count: 1 },
    ])
  })

  it('puts trackers without a recorded cause (pre-v23 failures) under Unknown, last', () => {
    expect(countByFailureKind([t(1, null), t(2, undefined), t(3, 'captcha')])).toEqual([
      { kind: 'captcha', label: 'Robot check', count: 1 },
      { kind: 'unknown', label: 'Other', count: 2 },
    ])
  })

  it('labels the refused-address and server-problem kinds (migration v29)', () => {
    expect(countByFailureKind([t(1, 'internal'), t(2, 'not_allowed'), t(3, 'network')])).toEqual([
      { kind: 'network', label: "Couldn't load", count: 1 },
      { kind: 'not_allowed', label: 'Address not allowed', count: 1 },
      { kind: 'internal', label: 'Problem on our side', count: 1 },
    ])
  })

  it('is empty for no trackers', () => {
    expect(countByFailureKind([])).toEqual([])
  })
})
