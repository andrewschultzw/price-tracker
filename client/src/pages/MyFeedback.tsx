import { useEffect, useState } from 'react'
import { MessageSquarePlus } from 'lucide-react'
import { listMyFeedback, feedbackAttachmentUrl, type FeedbackItem, type FeedbackStatus } from '../api'
import useTitle from '../useTitle'
import { errorText } from '../lib/error-text'
import { LoadFailed } from '../components/LoadFailed'
import { LinkedText, SafeLink } from '../components/SafeLink'

const STATUS: Record<FeedbackStatus, { label: string; className: string }> = {
  submitted: { label: 'Received', className: 'text-text-muted bg-surface-hover' },
  approved: { label: 'Planned', className: 'text-primary bg-primary/10' },
  in_progress: { label: 'In progress', className: 'text-warning bg-warning/10' },
  not_planned: { label: 'Not planned', className: 'text-text-muted bg-surface-hover' },
  fixed: { label: 'Done', className: 'text-success bg-success/10' },
}

function formatDate(s: string): string {
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString()
}

function FeedbackCard({ item }: { item: FeedbackItem }) {
  const status = STATUS[item.status] ?? STATUS.submitted
  return (
    <li className="bg-surface border border-border rounded-xl p-4" data-testid="feedback-item">
      <div className="flex flex-wrap items-center gap-2 mb-2 text-xs text-text-muted">
        <span className="font-medium text-text">#{item.id}</span>
        <span>{formatDate(item.created_at)}</span>
        <span className={`rounded-full px-2.5 py-0.5 font-medium ${status.className}`}>{status.label}</span>
        {item.fixed_in && <span>Fixed in {item.fixed_in}</span>}
        {item.page_path && <span className="truncate max-w-[16rem]">on {item.page_path}</span>}
      </div>
      <p className="text-sm text-text whitespace-pre-wrap break-words">
        <LinkedText text={item.message} />
      </p>
      {item.links.length > 0 && (
        <ul className="mt-2 space-y-0.5 text-sm">
          {item.links.map((l, i) => <li key={i}><SafeLink href={l} /></li>)}
        </ul>
      )}
      {item.attachments.length > 0 && (
        <div className="flex flex-wrap gap-2 mt-3">
          {item.attachments.map(a => (
            <a key={a.file_id} href={feedbackAttachmentUrl(a.file_id)} target="_blank" rel="noopener noreferrer">
              <img
                src={feedbackAttachmentUrl(a.file_id)}
                alt={`Screenshot for feedback #${item.id}`}
                width={a.width}
                height={a.height}
                loading="lazy"
                className="h-24 w-auto rounded-lg border border-border object-cover"
              />
            </a>
          ))}
        </div>
      )}
      {item.admin_note && (
        <div className="mt-3 text-sm bg-bg rounded-lg px-3 py-2">
          <span className="text-xs text-text-muted block mb-0.5">Reply</span>
          <span className="whitespace-pre-wrap break-words"><LinkedText text={item.admin_note} /></span>
        </div>
      )}
    </li>
  )
}

export default function MyFeedback() {
  useTitle('My feedback')
  const [items, setItems] = useState<FeedbackItem[] | null>(null)
  const [failed, setFailed] = useState<string | null>(null)

  const load = () => listMyFeedback().then(
    list => { setItems(list); setFailed(null) },
    err => {
      console.error('Failed to load feedback', err)
      setFailed(errorText(err))
    },
  )
  useEffect(() => { load() }, [])

  if (failed) return <LoadFailed what="your feedback" reason={failed} onRetry={load} />
  if (items === null) {
    return <div className="flex items-center justify-center h-64 text-text-muted">Loading...</div>
  }

  return (
    <div>
      <div className="flex items-center gap-3 mb-6">
        <MessageSquarePlus className="w-6 h-6 text-primary flex-shrink-0" />
        <div>
          <h1 className="text-2xl font-bold">My feedback</h1>
          <p className="text-text-muted text-sm mt-0.5">
            {items.length === 0
              ? 'Nothing sent yet. Use the Feedback button to tell us what you think.'
              : 'What you have sent, and where each one stands.'}
          </p>
        </div>
      </div>
      {items.length > 0 && (
        <ul className="space-y-3">
          {items.map(item => <FeedbackCard key={item.id} item={item} />)}
        </ul>
      )}
    </div>
  )
}
