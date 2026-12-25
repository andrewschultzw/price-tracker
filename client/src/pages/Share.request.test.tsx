import { afterEach, describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes } from 'react-router-dom'
import Share from './Share'

// The real api module (Share.test.tsx mocks it): only fetch is faked.
afterEach(() => { vi.unstubAllGlobals() })

describe('Share, what it asks the server', () => {
  it('looks the link up, notes that the item was asked for, then opens it', async () => {
    const calls: Array<[string, string]> = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push([init?.method ?? 'GET', String(url)])
      return init?.method === 'POST' ? new Response(null, { status: 204 })
        : new Response(JSON.stringify({ tracker_id: 42 }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
    render(
      <MemoryRouter initialEntries={['/share?url=https%3A%2F%2Fshop.example%2Fp%2Fwidget']}>
        <Routes>
          <Route path="/share" element={<Share />} />
          <Route path="/tracker/42" element={<div>the item</div>} />
        </Routes>
      </MemoryRouter>,
    )
    expect(await screen.findByText('the item')).toBeInTheDocument()
    expect(calls).toEqual([
      ['GET', '/api/trackers/match?url=https%3A%2F%2Fshop.example%2Fp%2Fwidget'],
      ['POST', '/api/trackers/42/asked-for'],
    ])
  })
})
