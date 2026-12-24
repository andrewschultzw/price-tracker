import { useCallback, useEffect, useState } from 'react';
import { getAlertChoices, getSettings } from '../api';
import { alertsConfigured } from './alert-channels';
import { buildHasPushKey, pushSupport } from './web-push';

/** What the card can offer: only what the server can send and this browser can get. */
export interface AlertOffer {
  email: boolean;
  /** 'iphone-steps': only once the app is on the Home Screen. */
  push: 'ok' | 'iphone-steps' | null;
  emailFrom: string | null;
}

type Setup = { alerts: 'unknown' | 'on' | 'off'; offer: AlertOffer | null };

/**
 * Whether to show someone with an item the "Want to hear when the price
 * drops?" card (`offer`), or, once they have answered it, that their alerts
 * are off (`off`). Neither for anyone with any alerts, nor when that can't
 * be told.
 */
export function useAlertSetup(hasItem: boolean) {
  const [setup, setSetup] = useState<Setup>({ alerts: 'unknown', offer: null });

  useEffect(() => {
    if (!hasItem) return;
    let cancelled = false;
    (async (): Promise<Setup> => {
      const settings = await getSettings();
      if (await alertsConfigured(settings)) return { alerts: 'on', offer: null };
      if (settings.alert_card_answered === 'true') return { alerts: 'off', offer: null };
      const can = await getAlertChoices();
      const support = can.push && buildHasPushKey() ? pushSupport() : 'unsupported';
      const push: AlertOffer['push'] = support === 'ok' ? 'ok' : support === 'ios-needs-pwa' ? 'iphone-steps' : null;
      const offer = can.email || push
        ? { email: can.email, push, emailFrom: can.email_from }
        : null;
      return { alerts: 'off', offer };
    })().then(
      found => { if (!cancelled) setSetup(found); },
      // Nothing to show the user: they didn't ask for the card.
      err => console.error('Could not tell whether alerts are set up', err),
    );
    return () => { cancelled = true; };
  }, [hasItem]);

  /** The card is finished with. Whether alerts are on is read again: they may have been turned on elsewhere meanwhile. */
  const close = useCallback(async () => {
    setSetup({ alerts: 'unknown', offer: null });
    try {
      const on = await alertsConfigured(await getSettings());
      setSetup({ alerts: on ? 'on' : 'off', offer: null });
    } catch (err) {
      console.error('Could not tell whether alerts are set up', err);
    }
  }, []);
  return { offer: setup.offer, off: setup.alerts === 'off' && !setup.offer, close };
}
