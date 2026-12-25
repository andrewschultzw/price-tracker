import { describe, it, expect, vi } from 'vitest';

vi.mock('../config.js', async orig => {
  const real = (await orig()) as Record<string, unknown> & { config: Record<string, unknown> };
  return { ...real, config: { ...real.config, publicUrl: 'https://prices.example.test' } };
});

const { reminderEmail, pausedEmail, trackerLine } = await import('./emails.js');

// The approved wording (2026-12-21, "items" since 2026-12-24), exactly. Made-up names and stores only.
const TOKEN = 'A'.repeat(43);
const t = (name: string, last_price: number | null, threshold_price: number | null, url = 'https://shop.example/x') =>
  ({ name, last_price, threshold_price, url, normalized_url: null });

describe('the reminder email', () => {
  it('reads as approved', () => {
    const mail = reminderEmail('Ada', 5, [t('Kettle', 18, 20), t('Lamp', 31.5, 30), t('Mug', 7.25, null)], TOKEN);
    expect(mail.subject).toBe('Still watching prices for you');
    expect(mail.text).toBe([
      'Hi Ada,',
      '',
      "It's been a couple of months since you last checked in on Price Tracker. Your 5 items are still watching prices, and here's what's happening with them right now:",
      '',
      '- Kettle: $18.00, below your target of $20.00',
      '- Lamp: $31.50, above your target of $30.00',
      '- Mug: $7.25',
      '',
      'See my items: https://prices.example.test/',
      '',
      "Not using it anymore? That's fine.",
      `I don't need my account: https://prices.example.test/pause-account#t=${TOKEN}`,
      "(we'll pause it and stop checking prices. Your items stay saved, and signing in any time turns everything back on.)",
      '',
      "If we don't hear from you in the next 30 days, we'll pause it for you.",
    ].join('\n'));
    expect(mail.html).toContain(`<a href="https://prices.example.test/pause-account#t=${TOKEN}" style="color: #2563eb;">I don't need my account</a>`);
    expect(mail.html).toContain('>See my items</a>');
  });

  it("escapes the user's own text in the HTML", () => {
    const mail = reminderEmail('<b>Ada</b> & co', 1, [t('<img src=x onerror=alert(1)>', 5, null)], TOKEN);
    expect(mail.html).not.toContain('<b>Ada</b>');
    expect(mail.html).not.toContain('<img');
    expect(mail.html).toContain('Hi &lt;b&gt;Ada&lt;/b&gt; &amp; co,');
    expect(mail.html).toContain('<li>&lt;img src=x onerror=alert(1)&gt;: $5.00</li>');
    expect(mail.subject).toBe('Still watching prices for you');
  });

  it("prices in the tracker's own store currency", () => {
    expect(trackerLine(t('Lamp', 12.5, 15, 'https://www.amazon.co.uk/dp/B000000001'))).toBe('Lamp: £12.50, below your target of £15.00');
    expect(trackerLine(t('Lamp', 20, 20))).toBe('Lamp: $20.00, below your target of $20.00');
  });
});

describe('the paused email', () => {
  it('reads as approved', () => {
    const mail = pausedEmail('Ada', 3);
    expect(mail.subject).toBe('Your Price Tracker account is paused');
    expect(mail.text).toBe([
      'Hi Ada,',
      '',
      "Since we haven't seen you in a while, we've paused your Price Tracker account and stopped checking prices on your 3 items. Nothing was deleted.",
      '',
      'Want it back? Just sign in and everything starts again right where it left off.',
      '',
      'Sign in: https://prices.example.test/login',
    ].join('\n'));
    expect(mail.html).toContain('>Sign in</a>');
  });

  it('with no items, says only that the account is paused', () => {
    expect(pausedEmail('Ada', 0).text).toContain("we've paused your Price Tracker account. Nothing was deleted.");
  });
});
