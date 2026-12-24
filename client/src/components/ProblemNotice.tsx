import { AlertCircle, Clock } from 'lucide-react'
import type { ProblemAction } from '../lib/problem'

interface Props {
  text: string
  /** Up to the owner: said in red. */
  needsYou: boolean
  actions: Array<{ kind: ProblemAction; label: string; run: () => void }>
  /** A check is running. */
  checking: boolean
  /** How the last "Try now" went. */
  tried: string | null
}

/** Why a store or an item can't be checked, and what can be done about it. */
export function ProblemNotice({ text, needsYou, actions, checking, tried }: Props) {
  const Icon = needsYou ? AlertCircle : Clock
  return (
    <div className={`rounded-lg px-3 py-3 text-sm ${needsYou ? 'bg-danger/10' : 'bg-surface-hover'}`}>
      <p className="flex items-start gap-2">
        <Icon className={`w-4 h-4 mt-0.5 flex-shrink-0 ${needsYou ? 'text-danger' : 'text-text-muted'}`} aria-hidden />
        <span className="min-w-0 break-words">{text}</span>
      </p>
      {actions.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-3">
          {actions.map(a => (
            <button
              key={a.kind}
              type="button"
              onClick={a.run}
              disabled={a.kind === 'try' && checking}
              className={`px-3 py-2 rounded-lg text-sm font-medium transition-colors disabled:opacity-50 ${
                a.kind === 'link' || a.kind === 'add'
                  ? 'bg-primary hover:bg-primary-dark text-white'
                  : 'bg-surface border border-border text-text hover:border-primary'}`}
            >
              {a.kind === 'try' && checking ? 'Trying...' : a.label}
            </button>
          ))}
        </div>
      )}
      <p role="status" className={tried ? 'mt-2 text-xs text-text-muted' : 'sr-only'}>{tried}</p>
    </div>
  )
}
