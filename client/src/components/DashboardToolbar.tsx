import { Search } from 'lucide-react'
import { FILTER_LABELS, type DashboardFilter, type DashboardSortMode } from '../lib/dashboard-filter'

const CHIP_LABELS = FILTER_LABELS
const CHIP_ORDER: DashboardFilter[] = ['all', 'active', 'below-target', 'errors', 'blocked', 'paused', 'purchased']
const SORT_LABELS: Record<DashboardSortMode, string> = {
  smart: 'Smart', price: 'Price', recent: 'Recently checked', alpha: 'A–Z',
}

interface DashboardToolbarProps {
  filter: DashboardFilter
  counts: Record<DashboardFilter, number>
  sort: DashboardSortMode
  query: string
  /** The tag shown, '' for all, and every tag there is to choose. */
  tag: string
  tags: string[]
  onTagChange: (tag: string) => void
  onQueryChange: (q: string) => void
  onFilterChange: (f: DashboardFilter) => void
  onSortChange: (s: DashboardSortMode) => void
}

export default function DashboardToolbar({ filter, counts, sort, query, tag, tags, onTagChange, onQueryChange, onFilterChange, onSortChange }: DashboardToolbarProps) {
  return (
    <div className="flex flex-wrap items-center gap-2 mb-4">
      <div className="relative">
        <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none" />
        <input
          type="search"
          value={query}
          onChange={e => onQueryChange(e.target.value)}
          placeholder="Filter items…"
          aria-label="Filter items"
          className="pl-9 pr-3 py-2 w-56 bg-surface border border-border rounded-lg text-sm text-text placeholder:text-text-muted focus:outline-none focus:border-primary/60"
        />
      </div>
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Filter by status">
        {CHIP_ORDER.map(f => {
          const selected = filter === f
          // Hide empty niche chips (paused/purchased/errors with 0) to avoid clutter;
          // All / Active / Below target always show. The *selected* chip is
          // never hidden, even at count 0 — a URL like ?filter=errors with
          // zero errored trackers must still show the selected chip so the
          // (now-empty) grid has a visible, deselectable filter state
          // instead of silently vanishing.
          if (!selected && counts[f] === 0 && (f === 'paused' || f === 'purchased' || f === 'errors' || f === 'blocked')) return null
          return (
            <button
              key={f}
              type="button"
              aria-pressed={selected}
              onClick={() => onFilterChange(f)}
              className={`px-3 py-1.5 rounded-full text-xs font-medium border transition-colors ${
                selected
                  ? 'bg-primary text-white border-primary'
                  : 'bg-surface text-text-muted border-border hover:text-text hover:border-primary/50'
              }`}
            >
              {CHIP_LABELS[f]} <span className={selected ? 'opacity-80' : 'opacity-60'}>{counts[f]}</span>
            </button>
          )
        })}
      </div>
      <div className="ml-auto flex flex-wrap items-center justify-end gap-x-4 gap-y-2 min-w-0">
        {/* No tags, no choice; but one asked for in the address can always be left again. */}
        {(tags.length > 0 || tag !== '') && (
          <label className="flex items-center gap-2 text-xs text-text-muted min-w-0">
            Tag
            <select
              value={tag}
              onChange={e => onTagChange(e.target.value)}
              className="min-w-0 max-w-36 bg-surface border border-border rounded-lg px-2 py-1.5 text-sm text-text focus:outline-none focus:border-primary/60"
            >
              <option value="">All tags</option>
              {(tag === '' || tags.includes(tag) ? tags : [tag, ...tags]).map(t => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
        )}
        <label className="flex items-center gap-2 text-xs text-text-muted">
          Sort
          <select
            value={sort}
            onChange={e => onSortChange(e.target.value as DashboardSortMode)}
            className="bg-surface border border-border rounded-lg px-2 py-1.5 text-sm text-text focus:outline-none focus:border-primary/60"
          >
            {Object.entries(SORT_LABELS).map(([v, label]) => <option key={v} value={v}>{label}</option>)}
          </select>
        </label>
      </div>
    </div>
  )
}
