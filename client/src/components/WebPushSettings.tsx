import { useEffect, useState, useCallback } from 'react';
import {
  getSubscriptionState,
  dropOtherUsersSubscription,
  subscribePush,
  unsubscribePush,
  testThisDevice,
  getDevices,
  removeDevice,
  type SubscriptionState,
} from '../lib/web-push';
import { getSettings, updateSettings } from '../api';
import type { WebPushDevice } from '../types';
import { errorText } from '../lib/error-text';
import { LoadFailed } from './LoadFailed';

function formatRelative(iso: string | null): string {
  if (!iso) return '';
  const ms = Date.now() - new Date(iso + 'Z').getTime();
  const min = Math.round(ms / 60000);
  if (min < 60) return `${min}m ago`;
  const hr = Math.round(min / 60);
  if (hr < 48) return `${hr}h ago`;
  return `${Math.round(hr / 24)}d ago`;
}

export function WebPushSettings() {
  const [state, setState] = useState<SubscriptionState | 'loading'>('loading');
  const [devices, setDevices] = useState<WebPushDevice[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [test, setTest] = useState<'sending' | 'sent' | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // Null until the settings have loaded: a choice that was never read must
  // not be saved over the real one.
  const [minConfidence, setMinConfidence] = useState<string | null>(null);
  const [savingConfidence, setSavingConfidence] = useState(false);
  const [savedConfidence, setSavedConfidence] = useState(false);

  const readDevices = useCallback(async () => {
    // A subscription left by another user on this browser isn't shown as
    // "enabled" for this one: it is unsubscribed and "Enable" is offered.
    await dropOtherUsersSubscription();
    setState(await getSubscriptionState());
    setDevices(await getDevices());
  }, []);

  const refresh = useCallback(async () => {
    try {
      await readDevices();
      const settings = await getSettings();
      setMinConfidence(settings.web_push_min_confidence || '');
      setLoadError(null);
    } catch (e) {
      setLoadError(errorText(e));
    }
  }, [readDevices]);

  useEffect(() => { refresh(); }, [refresh]);

  async function handleTest() {
    setTest('sending');
    setError(null);
    try {
      await testThisDevice();
      setTest('sent');
    } catch (e) {
      setTest(null);
      setError(errorText(e));
      // The device may be gone: show what's true now. Not the settings: a
      // choice below that isn't saved yet must stay.
      await readDevices().catch(err => console.error('Could not read the push devices after a failed test', err));
    }
  }

  async function handleEnable() {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      await subscribePush();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleDisable() {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      await unsubscribePush();
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleRemoveDevice(id: number) {
    setBusy(true);
    setError(null);
    setTest(null);
    try {
      await removeDevice(id);
      await refresh();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  }

  async function handleSaveMinConfidence() {
    if (minConfidence === null) return;
    setSavingConfidence(true);
    setSavedConfidence(false);
    setError(null);
    try {
      await updateSettings({
        web_push_min_confidence: minConfidence === 'LOW' ? '' : minConfidence,
      });
      setSavedConfidence(true);
      setTimeout(() => setSavedConfidence(false), 3000);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSavingConfidence(false);
    }
  }

  const helpText: Record<SubscriptionState | 'loading', string> = {
    'loading': 'Checking notification status...',
    'unsupported': "Your browser doesn't support push notifications.",
    'permission-denied': 'Notifications blocked. Enable in your browser settings.',
    'available': 'Receive price alerts as native browser notifications.',
    'enabled': 'You\'re receiving push notifications on this device.',
    'ios-needs-pwa': 'On an iPhone or iPad, notifications only work once Price Tracker is on your Home Screen:',
    'ios-too-old': 'Notifications need iOS or iPadOS 16.4 or later. Update this device to use them.',
  };

  const buttonLabel =
    state === 'enabled' ? 'Disable on this device' :
    state === 'available' ? 'Enable' :
    state === 'loading' ? '…' :
    'Enable';

  const buttonDisabled =
    busy ||
    test === 'sending' ||
    state === 'unsupported' ||
    state === 'permission-denied' ||
    state === 'loading';

  return (
    <div className="rounded-lg border border-border bg-surface p-4 mb-4">
      <div className="flex items-start justify-between gap-3 mb-2">
        <div>
          <h3 className="font-semibold">Browser notifications</h3>
          <p className="text-sm text-text-muted mt-1">{helpText[state]}</p>
          {state === 'ios-needs-pwa' && (
            <>
              <ol className="list-decimal pl-5 mt-2 space-y-1 text-sm text-text">
                <li>
                  Open your browser's Share menu and choose "Add to Home Screen". If it isn't there, open
                  this page in Safari.
                </li>
                <li>Open Price Tracker from its new icon. Sign in again if it asks.</li>
                <li>Come back to Settings there and tap "Enable".</li>
              </ol>
              <p className="text-sm text-text-muted mt-2">This needs iOS or iPadOS 16.4 or later.</p>
            </>
          )}
        </div>
        {state !== 'ios-needs-pwa' && state !== 'ios-too-old' && (
          <button
            onClick={state === 'enabled' ? handleDisable : handleEnable}
            disabled={buttonDisabled}
            className="px-3 py-1.5 rounded bg-primary text-white text-sm font-medium disabled:opacity-50 flex-shrink-0"
          >
            {buttonLabel}
          </button>
        )}
      </div>

      {state === 'enabled' && (
        <div className="mb-2">
          <button
            onClick={handleTest}
            disabled={test === 'sending' || busy}
            className="px-3 py-1.5 rounded bg-surface-hover text-text text-sm font-medium disabled:opacity-50"
          >
            {test === 'sending' ? 'Sending...' : 'Send a test'}
          </button>
          {test === 'sent' && (
            <p role="status" className="text-sm text-text-muted mt-2">
              Test sent. If you don't see it within a minute, check that this device allows notifications
              from your browser (or from Price Tracker, if you open it from its own icon) and that Do Not
              Disturb or Focus is off.
            </p>
          )}
        </div>
      )}

      {loadError && <LoadFailed compact what="your push settings" reason={loadError} onRetry={refresh} />}
      {error && <div role="alert" className="text-danger text-sm mb-2">{error}</div>}

      {minConfidence !== null && <div className="border-t border-border pt-3 mt-3">
        <div className="text-sm font-medium text-text mb-3">Which deals to alert on</div>
        <div className="flex items-end gap-3">
          <div className="flex-1">
            <select
              value={minConfidence || 'LOW'}
              onChange={e => setMinConfidence(e.target.value === 'LOW' ? '' : e.target.value)}
              disabled={savingConfidence}
              className="w-full bg-bg border border-border rounded-lg px-4 py-2.5 text-text focus:outline-none focus:border-primary disabled:opacity-50"
            >
              <option value="LOW">All deals</option>
              <option value="MEDIUM">Good deals only</option>
              <option value="HIGH">Strong deals only</option>
            </select>
          </div>
          <button
            onClick={handleSaveMinConfidence}
            disabled={savingConfidence}
            className="px-4 py-2.5 bg-primary hover:bg-primary-dark text-white rounded-lg text-sm font-medium transition-colors disabled:opacity-50 flex-shrink-0"
          >
            {savedConfidence ? 'Saved!' : savingConfidence ? 'Saving...' : 'Save'}
          </button>
        </div>
      </div>}

      {devices.length > 0 && (
        <div className="border-t border-border pt-3 mt-3">
          <div className="text-xs text-text-muted mb-2">Registered devices</div>
          <ul className="space-y-1">
            {devices.map(d => (
              <li key={d.id} className="flex items-center justify-between text-sm">
                <span className="text-text">
                  {d.device_label ?? `Device ${d.id}`}
                  <span className="text-text-muted ml-2">
                    · added {formatRelative(d.created_at)}
                    {d.last_used_at && ` · last notification ${formatRelative(d.last_used_at)}`}
                  </span>
                </span>
                <button
                  onClick={() => handleRemoveDevice(d.id)}
                  disabled={test === 'sending' || busy}
                  className="text-text-muted hover:text-danger text-xs disabled:opacity-50"
                >
                  Remove
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
