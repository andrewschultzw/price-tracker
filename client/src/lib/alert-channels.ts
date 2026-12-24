import { listWebPushDevices } from '../api';

/**
 * Whether a channel in the settings gets the user's messages. A saved email
 * address the server refuses gets nothing.
 */
export function hasSavedChannel(settings: Record<string, string>): boolean {
  const email = settings.email_recipient && settings.email_recipient_refused !== 'true';
  return !!(settings.discord_webhook_url || settings.ntfy_url || settings.generic_webhook_url || email);
}

/**
 * Whether the user's alerts can go anywhere: any of Discord, ntfy, a webhook,
 * email, or a browser with push turned on. The dashboard says "notify off"
 * only when this is false, so when the push devices can't be read it answers
 * true: never claim alerts are off without knowing.
 */
export async function alertsConfigured(settings: Record<string, string>): Promise<boolean> {
  if (hasSavedChannel(settings)) return true;
  try {
    return (await listWebPushDevices()).length > 0;
  } catch (err) {
    console.error('Could not read the push devices', err);
    return true;
  }
}
