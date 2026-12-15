import { useCallback, useEffect, useState } from 'react'
import { Copy, KeyRound } from 'lucide-react'
import { createAgentKey, listAgentKeys, revokeAgentKey, type AgentKeySummary, type CreatedAgentKey, type HttpError } from '../api'

// Keys for the feedback agent (it sees approved work only, never who sent it).
// A new key is shown once, here, and lives only in this component's state:
// it is gone on reload, and the server keeps only its hash.

const MAX_ACTIVE = 3
const LIMIT_MESSAGE = `At most ${MAX_ACTIVE} keys can be active. Revoke one to create another.`

function formatDate(s: string | null): string {
  if (!s) return 'never'
  const d = new Date(s)
  return Number.isNaN(d.getTime()) ? s : d.toLocaleString()
}

export default function AgentKeysPanel() {
  const [keys, setKeys] = useState<AgentKeySummary[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [created, setCreated] = useState<CreatedAgentKey | null>(null)
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  const [busy, setBusy] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)

  const load = useCallback(async () => {
    try {
      setKeys(await listAgentKeys())
      setLoadFailed(false)
    } catch (err) {
      console.error('Failed to load agent keys', err)
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => { void load() }, [load])

  const create = async () => {
    if (busy) return
    setBusy(true)
    setActionError(null)
    setCopied(null)
    try {
      setCreated(await createAgentKey())
      await load()
    } catch (err) {
      console.error('Failed to create an agent key', err)
      if ((err as HttpError).status === 409) {
        setActionError(LIMIT_MESSAGE)
        // The list here was out of date: show the keys that are active now.
        await load()
      } else {
        setActionError('The key could not be created. Please try again.')
      }
    } finally {
      setBusy(false)
    }
  }

  const revoke = async (k: AgentKeySummary) => {
    if (busy) return
    if (!confirm(`Revoke agent key ${k.prefix}…? Anything using it stops working at once.`)) return
    setBusy(true)
    setActionError(null)
    try {
      await revokeAgentKey(k.id)
      if (created?.id === k.id) setCreated(null)
      await load()
    } catch (err) {
      console.error('Failed to revoke an agent key', err)
      setActionError('The key could not be revoked. Please try again.')
    } finally {
      setBusy(false)
    }
  }

  const copy = async () => {
    if (!created) return
    try {
      await navigator.clipboard.writeText(created.key)
      setCopied('yes')
    } catch (err) {
      console.error('Failed to copy the agent key', err)
      setCopied('failed')
    }
  }

  const active = keys?.filter(k => !k.revoked_at).length ?? 0
  const atLimit = active >= MAX_ACTIVE

  return (
    <section className="mt-8 bg-surface border border-border rounded-xl p-4" aria-labelledby="agent-keys-heading">
      <header className="flex flex-wrap items-center justify-between gap-2 mb-3">
        <h2 id="agent-keys-heading" className="flex items-center gap-2 text-base font-semibold">
          <KeyRound className="w-4 h-4" /> Agent keys
        </h2>
        <button
          onClick={create}
          disabled={busy || keys === null || atLimit}
          className="text-sm bg-primary hover:bg-primary-dark text-white px-3 py-1.5 rounded-lg disabled:opacity-50 cursor-pointer"
        >
          Create agent key
        </button>
      </header>
      <p className="text-xs text-text-muted mb-3">
        The feedback agent can read approved feedback (never who sent it) and mark it in progress or back to approved.
        {atLimit && ` ${LIMIT_MESSAGE}`}
      </p>

      {created && (
        <div className="mb-4 rounded-lg border border-warning/40 bg-warning/10 p-3" data-testid="agent-key-created">
          <p className="text-sm text-warning mb-2">
            It won't be shown again. Store it with <code>secret set pricetracker.feedback_agent_key</code> in gbadmin's terminal.
          </p>
          <code className="block bg-bg border border-border rounded p-2 text-xs break-all mb-2" data-testid="agent-key-value">{created.key}</code>
          <div className="flex flex-wrap items-center gap-2">
            <button onClick={copy} className="text-sm bg-primary text-white px-3 py-1.5 rounded-lg flex items-center gap-1 cursor-pointer">
              <Copy className="w-3 h-3" /> Copy
            </button>
            <button onClick={() => { setCreated(null); setCopied(null) }} className="text-sm px-3 py-1.5 cursor-pointer">Done</button>
            {copied === 'yes' && <span className="text-xs text-success">Copied.</span>}
            {copied === 'failed' && <span className="text-xs text-danger">Could not copy. Select the key and copy it.</span>}
          </div>
        </div>
      )}

      {actionError && <p role="alert" className="mb-3 text-sm text-danger">{actionError}</p>}

      {loadFailed ? (
        <div className="py-4 text-center text-sm text-text-muted">
          Something went wrong loading agent keys.{' '}
          <button onClick={() => { setLoadFailed(false); setKeys(null); void load() }} className="text-primary hover:underline cursor-pointer">Try again</button>
        </div>
      ) : keys === null ? (
        <div className="py-4 text-center text-sm text-text-muted">Loading...</div>
      ) : keys.length === 0 ? (
        <p className="py-2 text-sm text-text-muted">No agent keys yet.</p>
      ) : (
        <ul className="divide-y divide-border">
          {keys.map(k => (
            <li key={k.id} className="py-2 flex flex-wrap items-center gap-3 text-sm" data-testid="agent-key">
              <code className="text-xs">{k.prefix}…</code>
              <span className="text-xs text-text-muted">created {formatDate(k.created_at)}</span>
              <span className="text-xs text-text-muted">last used {formatDate(k.last_used_at)}</span>
              {k.revoked_at
                ? <span className="text-xs text-text-muted">Revoked {formatDate(k.revoked_at)}</span>
                : <span className="text-xs text-success">Active</span>}
              <span className="flex-1" />
              {!k.revoked_at && (
                <button onClick={() => revoke(k)} disabled={busy} className="text-sm text-text-muted hover:text-danger disabled:opacity-50 cursor-pointer">
                  Revoke
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
