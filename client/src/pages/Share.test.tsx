import { describe, it, expect, vi, beforeEach } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'

vi.mock('../api')
import * as api from '../api'
import Share from './Share'

function Where() {
  const loc = useLocation()
  return <div data-testid="where">{loc.pathname + loc.search}</div>
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/share" element={<Share />} />
        <Route path="*" element={<Where />} />
      </Routes>
    </MemoryRouter>,
  )
}

beforeEach(() => {
  vi.mocked(api.matchTrackerByUrl).mockReset()
  vi.mocked(api.noteAskedFor).mockReset()
})

describe('Share', () => {
  it('a share with no link shows the dead-end at once, and looks nothing up', () => {
    renderAt('/share?title=Made-up%20note&text=no%20link%20here')
    expect(screen.getByText('Nothing to track in that share')).toBeInTheDocument()
    expect(api.matchTrackerByUrl).not.toHaveBeenCalled()
  })

  it('a new product goes to the add form, prefilled', async () => {
    vi.mocked(api.matchTrackerByUrl).mockResolvedValue({ tracker_id: null } as Awaited<ReturnType<typeof api.matchTrackerByUrl>>)
    renderAt('/share?url=https%3A%2F%2Fshop.example%2Fp%2Fwidget&title=Made-up%20Widget')
    expect(screen.getByText('Looking up shared product…')).toBeInTheDocument()
    expect(await screen.findByTestId('where')).toHaveTextContent('/add?url=https%3A%2F%2Fshop.example%2Fp%2Fwidget')
    expect(api.noteAskedFor).not.toHaveBeenCalled()
    expect(api.matchTrackerByUrl).toHaveBeenCalledWith('https://shop.example/p/widget')
  })

  it('a product already tracked goes to its tracker', async () => {
    vi.mocked(api.matchTrackerByUrl).mockResolvedValue({ tracker_id: 42 } as Awaited<ReturnType<typeof api.matchTrackerByUrl>>)
    renderAt('/share?url=https%3A%2F%2Fshop.example%2Fp%2Fwidget')
    expect(await screen.findByTestId('where')).toHaveTextContent('/tracker/42')
    expect(vi.mocked(api.noteAskedFor).mock.calls).toEqual([[42]])
  })

  it('opens it too when it could not be noted that it was asked for', async () => {
    vi.mocked(api.matchTrackerByUrl).mockResolvedValue({ tracker_id: 42 } as Awaited<ReturnType<typeof api.matchTrackerByUrl>>)
    vi.mocked(api.noteAskedFor).mockRejectedValue(new Error('down'))
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
    renderAt('/share?url=https%3A%2F%2Fshop.example%2Fp%2Fwidget')
    expect(await screen.findByTestId('where')).toHaveTextContent('/tracker/42')
    expect(logged).toHaveBeenCalledTimes(1)
    logged.mockRestore()
  })
})
