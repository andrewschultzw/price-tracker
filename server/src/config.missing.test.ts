import { describe, it, expect, afterEach } from 'vitest';
import { config, isEmailConfigured, isWebPushConfigured, missingEmailSettings, missingWebPushSettings } from './config.js';

const before = { ...config };
afterEach(() => { Object.assign(config, before); });

describe('settings that are missing are named, never shown', () => {
  it('email', () => {
    Object.assign(config, { smtpHost: 'mail.example.test', smtpPort: 587, smtpUser: '', smtpPass: '', smtpFrom: 'a@example.test' });
    expect(missingEmailSettings()).toEqual(['SMTP_USER', 'SMTP_PASS']);
    expect(isEmailConfigured()).toBe(false);
    Object.assign(config, { smtpUser: 'u', smtpPass: 'secret' });
    expect(missingEmailSettings()).toEqual([]);
    expect(isEmailConfigured()).toBe(true);
  });

  it('push', () => {
    Object.assign(config, { webPushVapidPublic: 'pub', webPushVapidPrivate: '', webPushSubject: 'mailto:a@example.test' });
    expect(missingWebPushSettings()).toEqual(['WEB_PUSH_VAPID_PRIVATE_KEY']);
    expect(isWebPushConfigured()).toBe(false);
    Object.assign(config, { webPushVapidPrivate: 'secret' });
    expect(missingWebPushSettings()).toEqual([]);
    expect(isWebPushConfigured()).toBe(true);
  });
});
