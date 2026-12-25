import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { Save, Send, CheckCircle, XCircle, MessageSquare, Bell, Webhook, Mail, Users } from 'lucide-react'
import { getSettings, updateSettings, testWebhook, testNtfy, testGenericWebhook, testEmail } from '../api'
import useTitle from '../useTitle'
import { WebPushSettings } from '../components/WebPushSettings'
import { AppKeysCard } from '../components/AppKeysCard'
import { ConnectedAppsCard } from '../components/ConnectedAppsCard'
import { PasswordCard } from '../components/PasswordCard'
import { InvitesCard } from '../components/InvitesCard'
import { WishlistCard } from '../components/WishlistCard'
import { AffiliateStatusCard } from '../components/AffiliateStatusCard'
import { DigestCard } from '../components/DigestCard'
import { SafeLink } from '../components/SafeLink'
import { LoadFailed } from '../components/LoadFailed'
import { errorText } from '../lib/error-text'

type ChannelKey = 'discord' | 'ntfy' | 'webhook' | 'email' | 'web_push'

interface ChannelConfig {
  key: ChannelKey
  settingKey: 'discord_webhook_url' | 'ntfy_url' | 'generic_webhook_url' | 'email_recipient' | null
  cooldownKey: 'discord_cooldown_hours' | 'ntfy_cooldown_hours' | 'webhook_cooldown_hours' | 'email_cooldown_hours' | null
  minConfidenceKey: 'discord_min_confidence' | 'ntfy_min_confidence' | 'webhook_min_confidence' | 'email_min_confidence' | 'web_push_min_confidence'
  icon: React.ReactNode
  title: string
  description: React.ReactNode
  placeholder?: string
  inputType?: 'url' | 'email'
  test?: (url: string, token?: string) => Promise<{ success: boolean; error?: string }>
}

const CHANNELS: ChannelConfig[] = [
  {
    key: 'discord',
    settingKey: 'discord_webhook_url',
    cooldownKey: 'discord_cooldown_hours',
    minConfidenceKey: 'discord_min_confidence',
    icon: <MessageSquare className="w-5 h-5 text-primary" />,
    title: 'Discord',
    description: (
      <>
        Paste a Discord channel webhook URL. Create one under{' '}
        <span className="text-text">Server Settings → Integrations → Webhooks</span>.
      </>
    ),
    placeholder: 'https://discord.com/api/webhooks/...',
    test: testWebhook,
  },
  {
    key: 'ntfy',
    settingKey: 'ntfy_url',
    cooldownKey: 'ntfy_cooldown_hours',
    minConfidenceKey: 'ntfy_min_confidence',
    icon: <Bell className="w-5 h-5 text-primary" />,
    title: 'ntfy (push notifications)',
    description: (
      <>
        Paste a ntfy topic URL — works with{' '}
        <SafeLink href="https://ntfy.sh" className="text-primary hover:underline">ntfy.sh</SafeLink>{' '}
        or any self-hosted instance. Install the ntfy app on your phone, subscribe to the same topic, and
        you'll get price drops as push notifications. Use a long, unguessable topic name since anyone
        who knows it can publish to it.
      </>
    ),
    placeholder: 'https://ntfy.sh/my-price-alerts-abc123',
    test: testNtfy,
  },
  {
    key: 'webhook',
    settingKey: 'generic_webhook_url',
    cooldownKey: 'webhook_cooldown_hours',
    minConfidenceKey: 'webhook_min_confidence',
    icon: <Webhook className="w-5 h-5 text-primary" />,
    title: 'Custom Webhook',
    description: (
      <>
        Any HTTPS endpoint that accepts a POST with JSON. Great for Home Assistant, Slack incoming
        webhooks, n8n, or your own bot. Payload:{' '}
        <code className="text-xs bg-bg px-1.5 py-0.5 rounded">{'{ event, tracker, current_price, savings, price_unconfirmed, error, timestamp }'}</code>
      </>
    ),
    placeholder: 'https://example.com/hooks/price-alerts',
    test: testGenericWebhook,
  },
  {
    key: 'email',
    settingKey: 'email_recipient',
    cooldownKey: 'email_cooldown_hours',
    minConfidenceKey: 'email_min_confidence',
    icon: <Mail className="w-5 h-5 text-primary" />,
    title: 'Email',
    description: (
      <>
        Get price alerts by email. Messages are sent from{' '}
        <span className="text-text">alerts@schultzsolutions.tech</span>.
      </>
    ),
    placeholder: 'you@example.com',
    inputType: 'email',
    test: testEmail,
  },
]

export default function SettingsPage() {
  useTitle('Settings')
  const [values, setValues] = useState<Record<ChannelKey, string>>({ discord: '', ntfy: '', webhook: '', email: '', web_push: '' })
  // Per-channel cooldown overrides. Empty string = use server default
  // (config.notificationCooldownHours, currently 72h). "0" = no cooldown.
  const [cooldowns, setCooldowns] = useState<Record<ChannelKey, string>>({ discord: '', ntfy: '', webhook: '', email: '', web_push: '' })
  // Per-channel minimum confidence level. Empty string = 'LOW' (all deals).
  const [minConfidences, setMinConfidences] = useState<Record<ChannelKey, string>>({ discord: '', ntfy: '', webhook: '', email: '', web_push: '' })
  // ntfy has an optional second input — the Bearer token, for self-hosted
  // instances with auth-default-access=deny-all. Empty string = no auth.
  const [ntfyToken, setNtfyToken] = useState('')
  // The saved alert address is one the server doesn't send to.
  const [emailRefused, setEmailRefused] = useState(false)
  const [shareDisplayName, setShareDisplayName] = useState(false)
  const [shareInDealFeed, setShareInDealFeed] = useState(false)
  const [savingCommunity, setSavingCommunity] = useState(false)
  const [savedCommunity, setSavedCommunity] = useState(false)
  // The wishlist card asks again after each save: the display name is also what guests see until a wishlist name is saved.
  const [communitySaves, setCommunitySaves] = useState(0)
  const [savingKey, setSavingKey] = useState<ChannelKey | null>(null)
  const [savedKey, setSavedKey] = useState<ChannelKey | null>(null)
  const [testingKey, setTestingKey] = useState<ChannelKey | null>(null)
  const [testResult, setTestResult] = useState<{ key: ChannelKey; ok: boolean; error?: string } | null>(null)

  // Nothing here can be edited or saved until the real settings have loaded:
  // blank fields saved over them would turn alerts off.
  const [loaded, setLoaded] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saveError, setSaveError] = useState<{ key: ChannelKey | 'community'; text: string } | null>(null)

  const load = async () => {
    try {
      const s = await getSettings()
      setValues({
        discord: s.discord_webhook_url || '',
        ntfy: s.ntfy_url || '',
        webhook: s.generic_webhook_url || '',
        email: s.email_recipient || '',
        web_push: '',
      })
      setCooldowns({
        discord: s.discord_cooldown_hours || '',
        ntfy: s.ntfy_cooldown_hours || '',
        webhook: s.webhook_cooldown_hours || '',
        email: s.email_cooldown_hours || '',
        web_push: '',
      })
      setMinConfidences({
        discord: s.discord_min_confidence || '',
        ntfy: s.ntfy_min_confidence || '',
        webhook: s.webhook_min_confidence || '',
        email: s.email_min_confidence || '',
        web_push: s.web_push_min_confidence || '',
      })
      setNtfyToken(s.ntfy_token || '')
      setEmailRefused(s.email_recipient_refused === 'true')
      setShareDisplayName(s.share_display_name === 'true')
      setShareInDealFeed(s.share_in_deal_feed === 'true')
      setLoadError(null)
      setLoaded(true)
    } catch (err) {
      setLoadError(errorText(err))
    }
  }
  useEffect(() => { load() }, [])

  const showSaveError = (key: ChannelKey | 'community', err: unknown) => {
    const text = errorText(err)
    if (text) setSaveError({ key, text })
  }

  const handleSave = async (ch: ChannelConfig) => {
    setSavedKey(null)
    setSaveError(null)
    // Before anything is sent: the server saves one setting after another, so
    // refusing this there would leave the ones before it saved.
    if (ch.cooldownKey && !/^\d*$/.test(cooldowns[ch.key])) {
      setSaveError({ key: ch.key, text: 'The hours to wait must be a whole number, 0 or more.' })
      return
    }
    setSavingKey(ch.key)
    try {
      const payload: Record<string, string> = {}
      if (ch.settingKey) payload[ch.settingKey] = values[ch.key]
      if (ch.cooldownKey) payload[ch.cooldownKey] = cooldowns[ch.key]
      payload[ch.minConfidenceKey] = minConfidences[ch.key]
      if (ch.key === 'ntfy') payload.ntfy_token = ntfyToken
      await updateSettings(payload)
      if (ch.key === 'email') setEmailRefused(false) // a refused address isn't saved
      setSavedKey(ch.key)
      setTimeout(() => setSavedKey(k => (k === ch.key ? null : k)), 3000)
    } catch (err) {
      showSaveError(ch.key, err)
    } finally {
      setSavingKey(null)
    }
  }

  const handleCommunitySave = async () => {
    setSavingCommunity(true)
    setSavedCommunity(false)
    setSaveError(null)
    try {
      await updateSettings({
        share_display_name: shareDisplayName ? 'true' : 'false',
        share_in_deal_feed: shareInDealFeed ? 'true' : 'false',
      })
      setSavedCommunity(true)
      setTimeout(() => setSavedCommunity(false), 3000)
    } catch (err) {
      showSaveError('community', err)
    } finally {
      setSavingCommunity(false)
      setCommunitySaves(n => n + 1)
    }
  }

  const handleTest = async (ch: ChannelConfig) => {
    if (!ch.test || !values[ch.key]) return
    setTestingKey(ch.key)
    setTestResult(null)
    try {
      const result = ch.key === 'ntfy'
        ? await ch.test(values.ntfy, ntfyToken || undefined)
        : await ch.test(values[ch.key])
      setTestResult({ key: ch.key, ok: result.success, error: result.error })
    } catch (err) {
      const text = errorText(err)
      if (text) setTestResult({ key: ch.key, ok: false, error: text })
    } finally {
      setTestingKey(null)
      // Success auto-dismisses after 5s; failure sticks until next interaction
      setTimeout(() => setTestResult(r => (r?.key === ch.key && r.ok ? null : r)), 5000)
    }
  }

  return (
    <div className="max-w-2xl mx-auto">
      <h1 className="text-2xl font-bold mb-2">Settings</h1>
      <p className="text-text-muted text-sm mb-6">
        Choose where your alerts go. You'll get them everywhere you set up.
      </p>

      {!loaded && (loadError
        ? <div className="mb-4"><LoadFailed compact what="your notification settings" reason={loadError} onRetry={load} /></div>
        : <div className="flex items-center justify-center h-32 text-text-muted">Loading...</div>)}

      {loaded && <div className="flex flex-col gap-4">
        {CHANNELS.map(ch => {
          const val = values[ch.key]
          const saving = savingKey === ch.key
          const saved = savedKey === ch.key
          const testing = testingKey === ch.key
          const testForThis = testResult?.key === ch.key ? testResult : null
          const hasConfigInput = ch.settingKey !== null

          return (
            <div key={ch.key} className="bg-surface border border-border rounded-xl p-4 sm:p-6">
              <div className="flex items-center gap-2 mb-2">
                {ch.icon}
                <h2 className="text-lg font-semibold">{ch.title}</h2>
              </div>
              <p className="text-text-muted text-sm mb-4">{ch.description}</p>

              {hasConfigInput && (
                <>
                  <label className="block text-sm font-medium text-text-muted mb-1.5">{ch.inputType === 'email' ? 'Email address' : 'URL'}</label>
                  <input
                    type={ch.inputType ?? 'url'}
                    value={val}
                    onChange={e => setValues(v => ({ ...v, [ch.key]: e.target.value }))}
                    placeholder={ch.placeholder}
                    className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary mb-4"
                  />
                </>
              )}

              {ch.key === 'email' && emailRefused && (
                <p role="alert" className="mb-4 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">
                  Alert emails are off: we can't send to the address saved here. Enter just the email address, like name@example.com, and press Save.
                </p>
              )}

              {ch.key === 'ntfy' && (
                <>
                  <label className="block text-sm font-medium text-text-muted mb-1.5">
                    Access token <span className="text-text-muted/60 font-normal">(optional — for self-hosted instances with auth)</span>
                  </label>
                  <input
                    type="password"
                    value={ntfyToken}
                    onChange={e => setNtfyToken(e.target.value)}
                    placeholder="tk_..."
                    className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary mb-4 font-mono text-sm"
                    autoComplete="off"
                  />
                </>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-4">
                {ch.cooldownKey && (
                  <div>
                    <label className="block text-sm font-medium text-text-muted mb-1.5">
                      Hours before repeating an alert
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={1}
                      value={cooldowns[ch.key]}
                      onChange={e => setCooldowns(c => ({ ...c, [ch.key]: e.target.value }))}
                      placeholder="72"
                      className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text placeholder-text-muted/50 focus:outline-none focus:border-primary"
                    />
                  </div>
                )}
                <div>
                  <label className="block text-sm font-medium text-text-muted mb-1.5">
                    Which deals to alert on
                  </label>
                  <select
                    value={minConfidences[ch.key] || 'LOW'}
                    onChange={e => setMinConfidences(m => ({ ...m, [ch.key]: e.target.value === 'LOW' ? '' : e.target.value }))}
                    className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text focus:outline-none focus:border-primary"
                  >
                    <option value="LOW">All deals</option>
                    <option value="MEDIUM">Good deals only</option>
                    <option value="HIGH">Strong deals only</option>
                  </select>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <button
                  onClick={() => handleSave(ch)}
                  disabled={saving}
                  className="flex items-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
                >
                  {saved ? <CheckCircle className="w-4 h-4" /> : <Save className="w-4 h-4" />}
                  {saved ? 'Saved!' : saving ? 'Saving...' : 'Save'}
                </button>
                {ch.test && (
                  <button
                    onClick={() => handleTest(ch)}
                    disabled={!val || testing}
                    className="flex items-center gap-2 px-4 py-2.5 bg-surface-hover text-text-muted hover:text-text rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
                  >
                    <Send className="w-4 h-4" />
                    {testing ? 'Sending...' : 'Test'}
                  </button>
                )}
                {testForThis?.ok && (
                  <span className="flex items-center gap-1 text-sm text-success">
                    <CheckCircle className="w-4 h-4" /> Sent!
                  </span>
                )}
              </div>
              {saveError?.key === ch.key && (
                <p role="alert" className="mt-3 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">Couldn't save. {saveError.text}</p>
              )}
              {testForThis && !testForThis.ok && (
                <div className="mt-3 flex items-start gap-2 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">
                  <XCircle className="w-4 h-4 flex-shrink-0 mt-0.5" />
                  <div className="min-w-0 break-words">
                    <div className="font-medium">Test failed</div>
                    {testForThis.error && (
                      <div className="text-xs text-danger/80 mt-0.5 font-mono break-all">{testForThis.error}</div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )
        })}
      </div>}

      <WebPushSettings />

      <div className="mt-4">
        <PasswordCard />
      </div>

      <div className="mt-4">
        <ConnectedAppsCard />
      </div>

      <div className="mt-4">
        <AppKeysCard />
      </div>

      <div className="mt-4">
        <InvitesCard />
      </div>

      <div className="mt-4">
        <WishlistCard reloadOn={communitySaves} />
      </div>

      {loaded && <div className="bg-surface border border-border rounded-xl p-4 sm:p-6 mt-4">
        <div className="flex items-center gap-2 mb-2">
          <Users className="w-5 h-5 text-primary" />
          <h2 className="text-lg font-semibold">Community</h2>
        </div>
        <p className="text-text-muted text-sm mb-4">
          When other users track the same products you do, the dashboard shows a small
          "Also tracked by N" indicator. Turn this on to let those users see your
          display name too; off keeps you anonymous.
        </p>
        <label className="flex items-center gap-2 cursor-pointer mb-4">
          <input
            type="checkbox"
            checked={shareDisplayName}
            onChange={e => setShareDisplayName(e.target.checked)}
            className="rounded"
          />
          <span className="text-sm">Show my display name to other users on items we both watch</span>
        </label>
        <div className="border-t border-border pt-4 mb-4">
          <label className="flex items-start gap-2 cursor-pointer mb-1">
            <input
              type="checkbox"
              checked={shareInDealFeed}
              onChange={e => setShareInDealFeed(e.target.checked)}
              className="rounded mt-0.5"
            />
            <span className="text-sm">Share my biggest drops with the community deal feed</span>
          </label>
          <p className="text-xs text-text-muted ml-6">
            Anonymous. Other users see the price + product, never your name. Default off. View the public deal feed at <Link to="/deals" className="text-primary hover:underline">/deals</Link>.
          </p>
        </div>
        <button
          onClick={handleCommunitySave}
          disabled={savingCommunity}
          className="flex items-center gap-2 px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50"
        >
          {savedCommunity ? <CheckCircle className="w-4 h-4" /> : <Save className="w-4 h-4" />}
          {savedCommunity ? 'Saved!' : savingCommunity ? 'Saving...' : 'Save'}
        </button>
        {saveError?.key === 'community' && (
          <p role="alert" className="mt-3 text-sm text-danger bg-danger/10 rounded-lg px-3 py-2">Couldn't save. {saveError.text}</p>
        )}
      </div>}

      <DigestCard />

      <AffiliateStatusCard />
    </div>
  )
}
