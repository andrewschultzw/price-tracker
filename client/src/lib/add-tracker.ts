/**
 * Pure helpers for the Add Tracker form (quick discounts, URL gating,
 * Advanced-section validation). Kept out of the component so they are
 * unit-testable without rendering.
 */

export const DISCOUNT_OPTIONS = [5, 10, 15] as const

/**
 * Target price for `percent` off `price`, rounded to the nearest cent.
 * Rounds in integer cents (nudged with EPSILON so values like 1.005 don't
 * fall on the wrong side of a binary-float tie) and never returns below one
 * cent. Returns null when the price isn't a usable positive number.
 */
export function discountedPrice(price: number, percent: number): number | null {
  if (!Number.isFinite(price) || price <= 0) return null
  if (!Number.isFinite(percent) || percent < 0 || percent >= 100) return null
  const cents = Math.round(price * (100 - percent) * (1 + Number.EPSILON))
  return Math.max(cents, 1) / 100
}

/**
 * True for an http(s) URL that looks complete enough to scrape: a host with a
 * dot and an alphabetic TLD of 2+ letters. Partial input like "https://www.am"
 * or "amazon" returns false, so typing doesn't fire detection.
 */
export function isDetectableUrl(raw: string): boolean {
  const value = raw.trim()
  if (!value || /\s/.test(value)) return false
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  return /^[^.]+(\.[^.]+)*\.[a-z]{2,}$/i.test(parsed.hostname)
}

/** Error text for the check interval (minutes, as the select's string value). */
export function intervalError(interval: string): string {
  const n = Number(interval)
  return Number.isInteger(n) && n >= 1 ? '' : 'Choose how often to check'
}
