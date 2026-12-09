import { describe, it, expect } from 'vitest'
import { discountedPrice, intervalError, isDetectableUrl } from './add-tracker'

describe('discountedPrice', () => {
  it('takes the percentage off', () => {
    expect(discountedPrice(100, 10)).toBe(90)
    expect(discountedPrice(199.99, 5)).toBe(189.99)
    expect(discountedPrice(80, 15)).toBe(68)
  })

  it('rounds to the nearest cent', () => {
    // 19.99 * 0.85 = 16.9915
    expect(discountedPrice(19.99, 15)).toBe(16.99)
    // 24.99 * 0.90 = 22.491
    expect(discountedPrice(24.99, 10)).toBe(22.49)
    // 9.99 * 0.95 = 9.4905 -> 9.49 ; 0.50 * 0.90 = 0.45
    expect(discountedPrice(9.99, 5)).toBe(9.49)
    expect(discountedPrice(0.5, 10)).toBe(0.45)
  })

  it('rounds exact half-cents up, not down', () => {
    // 1.05 * 0.95 = 0.9975 -> 1.00 ; 10.10 * 0.95 = 9.595 -> 9.60
    expect(discountedPrice(1.05, 5)).toBe(1)
    expect(discountedPrice(10.1, 5)).toBe(9.6)
  })

  it('never returns less than one cent', () => {
    expect(discountedPrice(0.01, 15)).toBe(0.01)
  })

  it('returns null for unusable input', () => {
    expect(discountedPrice(0, 10)).toBeNull()
    expect(discountedPrice(-5, 10)).toBeNull()
    expect(discountedPrice(NaN, 10)).toBeNull()
    expect(discountedPrice(50, 100)).toBeNull()
    expect(discountedPrice(50, -1)).toBeNull()
  })
})

describe('isDetectableUrl', () => {
  it('accepts complete http(s) URLs', () => {
    expect(isDetectableUrl('https://shop.example.com/item/1')).toBe(true)
    expect(isDetectableUrl('  http://example.org/p?x=1  ')).toBe(true)
  })

  it('ignores incomplete or non-web input', () => {
    expect(isDetectableUrl('')).toBe(false)
    expect(isDetectableUrl('example.com')).toBe(false)
    expect(isDetectableUrl('https://')).toBe(false)
    expect(isDetectableUrl('https://www')).toBe(false)
    expect(isDetectableUrl('https://www.example.')).toBe(false)
    expect(isDetectableUrl('https://www.example.c')).toBe(false)
    expect(isDetectableUrl('ftp://example.com/x')).toBe(false)
    expect(isDetectableUrl('https://example.com/a b')).toBe(false)
  })
})

describe('Advanced field validation', () => {
  it('flags a non-numeric interval', () => {
    expect(intervalError('360')).toBe('')
    expect(intervalError('')).not.toBe('')
    expect(intervalError('abc')).not.toBe('')
    expect(intervalError('0')).not.toBe('')
  })
})
