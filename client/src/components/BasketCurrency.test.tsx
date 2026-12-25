import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { MemoryRouter } from 'react-router-dom'
import type { BasketMember, Project, ProjectNotificationRecord } from '../types'
import { basketCurrency, deriveBasketTotal, deriveCompositeVerdict } from '../lib/basket'
import { BasketTotalCard } from './BasketTotalCard'
import { ProjectListCard } from './ProjectListCard'
import { BasketMembersTable } from './BasketMembersTable'
import { RecentAlertsSection } from './RecentAlertsSection'

// Made-up projects and products only: this repo is public.
const project: Project = { id: 1, user_id: 1, name: 'Made-up kitchen', target_total: 100, status: 'active', created_at: '', updated_at: '' }
const member = (id: number, price: number | null, currency?: string): BasketMember => ({
  tracker_id: id, tracker_name: `Made-up item ${id}`, last_price: price, tracker_status: 'active',
  per_item_ceiling: id === 1 ? 45 : null, position: id, ai_verdict_tier: null, ai_verdict_reason: null, currency,
})
const pounds = [member(1, 30, 'GBP'), member(2, 50, 'GBP')]
const mixed = [member(1, 30, 'USD'), member(2, 50, 'EUR')]

describe("a basket's currency", () => {
  it('one currency: its total; mixed: none, and the verdict holds', () => {
    expect(basketCurrency(pounds)).toBe('GBP')
    expect(deriveBasketTotal(pounds)).toBe(80)
    expect(basketCurrency(mixed)).toBeNull()
    expect(deriveBasketTotal(mixed)).toBeNull()
    expect(deriveCompositeVerdict(project, mixed)).toBe('HOLD')
    // An older server sends no currency: dollars.
    expect(basketCurrency([member(1, 30), member(2, 50)])).toBe('USD')
    expect(basketCurrency([])).toBe('USD')
  })

  it('the total card in pounds', () => {
    render(<BasketTotalCard project={project} members={pounds} />)
    expect(screen.getByText('£80.00')).toBeInTheDocument()
    expect(screen.getByText('/ £100.00')).toBeInTheDocument()
    expect(screen.getByText('▼ £20.00 under target')).toBeInTheDocument()
  })

  it('the total card with mixed items: a figure per currency, a plain target, and why', () => {
    render(<BasketTotalCard project={project} members={mixed} />)
    expect(screen.getByText('$30.00 + €50.00')).toBeInTheDocument()
    expect(screen.getByText('/ 100.00')).toBeInTheDocument()
    expect(screen.getByText(/Items in different currencies/)).toBeInTheDocument()
    expect(screen.queryByText(/under target|over target/)).toBeNull()
  })

  it('the list card in pounds, and its mixed note', () => {
    const { unmount } = render(<MemoryRouter><ProjectListCard project={project} members={pounds} lastAlertAt={null} /></MemoryRouter>)
    expect(screen.getByText(/£80\.00 \/ £100\.00 target/)).toBeInTheDocument()
    unmount()
    render(<MemoryRouter><ProjectListCard project={project} members={mixed} lastAlertAt={null} /></MemoryRouter>)
    expect(screen.getByText(/— \/ 100\.00 target · items in different currencies/)).toBeInTheDocument()
  })

  it("each member's price and the most to pay for it in its own currency", () => {
    render(<BasketMembersTable projectId={1} members={[member(1, 30, 'GBP'), member(2, 50, 'EUR')]} onChange={() => {}} />)
    expect(screen.getByText('£30.00')).toBeInTheDocument()
    expect(screen.getByText("most you'd pay: £45.00")).toBeInTheDocument()
    expect(screen.getByText('€50.00')).toBeInTheDocument()
  })

  it("recent bundle alerts in the basket's currency", () => {
    const n: ProjectNotificationRecord = { id: 1, project_id: 1, channel: 'email', basket_total: 80, target_total: 100, ai_commentary: null, sent_at: '2026-01-01 00:00:00' }
    render(<RecentAlertsSection notifications={[n]} currency="GBP" />)
    expect(screen.getByText('£80.00, alert sent')).toBeInTheDocument()
  })
})
