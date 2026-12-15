import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import AffiliateDisclosure from './AffiliateDisclosure'
import { _resetPublicConfigCacheForTests } from '../lib/use-public-config'

function mockServer(config: Record<string, unknown>) {
  vi.spyOn(globalThis, 'fetch').mockImplementation(async input => {
    const url = String(input)
    if (url.includes('/api/public/config')) return new Response(JSON.stringify(config))
    // Savings line: nothing logged yet, so it stays hidden.
    return new Response(JSON.stringify({ total_saved: 0, since: null }))
  })
}

beforeEach(() => _resetPublicConfigCacheForTests())
afterEach(() => vi.restoreAllMocks())

const renderFooter = () => render(<MemoryRouter><AffiliateDisclosure /></MemoryRouter>)

describe('footer version', () => {
  it('shows the release the server reports', async () => {
    mockServer({ amazon_affiliate_enabled: false, amazon_affiliate_tag: null, version: 'v26.12.15.2' })
    renderFooter()
    expect(await screen.findByText('Price Tracker v26.12.15.2')).toBeInTheDocument()
  })

  it.each([
    ['no version (an older server)', {}],
    ['"dev" (no deploy manifest)', { version: 'dev' }],
    ['"unknown" (the release step failed)', { version: 'unknown' }],
  ])('shows no version for %s', async (_label, extra) => {
    // Affiliate on, so its line proves the config has loaded before we look.
    mockServer({ amazon_affiliate_enabled: true, amazon_affiliate_tag: 'made-up-20', ...extra })
    renderFooter()
    expect(await screen.findByText(/As an Amazon Associate/)).toBeInTheDocument()
    expect(screen.queryByText(/Price Tracker/)).toBeNull()
  })
})
