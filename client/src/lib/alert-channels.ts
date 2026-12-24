import { listWebPushDevices } from '../api';

/**
 * Whether the user's alerts can go anywhere: any of Discord, ntfy, a webhook,
 * email, or a browser with push turned on. The dashboard says "notify off"
 * only when this is false, so when the push devices can't be read it answers
 * true: never claim alerts are off without knowing.
 */
export async function alertsConfigured(settings: Record<string, string>): Promise<boolean> {
  if (settings.discord_webhook_url || settings.ntfy_url || settings.generic_webhook_url || settings.email_recipient) {
    return true;
  }
  try {
    return (await listWebPushDevices()).length > 0;
  } catch (err) {
    console.error('Could not read the push devices', err);
    return true;
  }
}
