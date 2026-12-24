import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../net/egress.js', async original => ({ ...await original<object>(), notifyFetch: vi.fn() }));

import type { Tracker } from '../db/queries.js';
import { notifyFetch } from '../net/egress.js';
import { combineReasons, type AlertReason } from './alert-reason.js';
import { sendDiscordPriceAlert } from './discord.js';
import { buildCombinedPriceAlertEmail, buildPriceAlertEmail, type CombinedAlertItem } from './email.js';
import { sendNtfyPriceAlert } from './ntfy.js';
import { sendGenericPriceAlert } from './webhook.js';

// Made-up data only.
const lamp = (threshold_price: number | null) =>
  ({ id: 1, name: 'Made-up lamp', url: 'https://shop.example/lamp', threshold_price, last_price: 45, user_id: 1 }) as Tracker;
const sent = () => JSON.parse(String((vi.mocked(notifyFetch).mock.calls.at(-1)![1] as { body: string }).body));

async function discord(target: number | null, price: number, why: AlertReason) {
  await sendDiscordPriceAlert(lamp(target), price, 'https://discord.com/api/webhooks/fake', null, null, null, why);
  const [embed] = sent().embeds;
  return { title: embed.title, ...Object.fromEntries(embed.fields.map((f: { name: string; value: string }) => [f.name, f.value])) };
}
async function ntfy(target: number | null, price: number, why: AlertReason) {
  await sendNtfyPriceAlert(lamp(target), price, 'https://ntfy.example/dana', undefined, null, null, null, why);
  return sent();
}
const email = (target: number | null, price: number, why: AlertReason) => buildPriceAlertEmail(lamp(target), price, null, null, null, why)!;

beforeEach(() => {
  vi.mocked(notifyFetch).mockReset().mockImplementation(async () => new Response('') as never);
});

const LOW: AlertReason = { tier: 'low_90d', context: 'Lowest price in 90 days (prev. $43.00)' };
const BELOW = { rule: 'below_usual' as const, text: '15% below its usual $45.00', comparedWith: 45 };
const DROP = { rule: 'any_drop' as const, text: 'Dropped from $45.00 to $38.25', comparedWith: 45 };

// $42 with a target of $40 used to read "Savings: $-2.00".
describe('a price above the target', () => {
  it('has a target and nothing saved, in every message a person reads', async () => {
    const fields = await discord(40, 42, LOW);
    expect(fields).toMatchObject({ Threshold: '$40.00', Record: LOW.context });
    expect(fields).not.toHaveProperty('Savings');
    expect((await ntfy(40, 42, LOW)).message).toContain('Now $42.00 (target $40.00)');
    const { text, html } = email(40, 42, LOW);
    for (const part of [text, html]) {
      expect(part).toContain('Target');
      expect(part).not.toContain('Savings');
      expect(part).not.toMatch(/-\$|\$-/);
    }
  });

  it('at the target or below it, what is saved is there as before; the webhook keeps its number', async () => {
    expect(await discord(40, 40, LOW)).toMatchObject({ Savings: '$0.00' });
    expect(await discord(40, 38, LOW)).toMatchObject({ Savings: '$2.00' });
    expect((await ntfy(40, 38, LOW)).message).toContain('(target $40.00, save $2.00)');
    expect(email(40, 38, LOW).text).toContain('Target: $40.00\nSavings: $2.00');
    await sendGenericPriceAlert(lamp(40), 42, 'https://hook.example/in', null, null, null, LOW);
    expect(sent().savings).toBe(-2);
  });
});

describe('the newer rules in words', () => {
  const both = combineReasons(null, [BELOW, DROP])!;

  it('one line, the strongest reason first', () => {
    expect(both).toEqual({ tier: 'below_usual', context: '15% below its usual $45.00. Also: dropped from $45.00 to $38.25' });
    expect(combineReasons(LOW, [])).toBe(LOW);
    expect(combineReasons(null, [])).toBeNull();
    const order = (tier: string, news = [BELOW, DROP]) => combineReasons({ tier, context: 'X' }, news)!;
    expect(order('low_all_time').context).toMatch(/^X\. Also: 15% below its usual \$45\.00; dropped/);
    expect(order('back_in_stock').tier).toBe('back_in_stock');
    expect(order('low_30d').context).toMatch(/^15% .*\. Also: x; dropped/);
    expect(order('low_30d', [DROP]).tier).toBe('low_30d');
  });

  it('Discord, ntfy and email name them without a target, and keep "Price drop" with one', async () => {
    expect(await discord(null, 38.25, both)).toEqual({ title: 'Below Usual Price: Made-up lamp', 'Current Price': '$38.25', Why: both.context });
    expect((await ntfy(null, 38.25, both)).title).toBe('Below Usual Price: Made-up lamp');
    expect(email(null, 38.25, both).subject).toBe('Below usual price: Made-up lamp is $38.25');
    expect(email(null, 38.25, both).text).toContain(`Why: ${both.context}`);
    expect(email(null, 38.25, combineReasons(null, [DROP])!).subject).toBe('Price drop: Made-up lamp is $38.25');
    expect((await ntfy(40, 38.25, both)).title).toBe('Price Drop: Made-up lamp');
  });

  it('an email about several items says why for each', () => {
    const item = (over: Partial<CombinedAlertItem>): CombinedAlertItem => ({
      trackerId: 1, productName: 'Made-up lamp', url: 'https://shop.example/lamp', price: 38.25, oldPrice: 45, thresholdPrice: null,
      confidence: null, aiCommentary: null, condition: null, low: both, currency: 'USD', ...over,
    });
    const { text, html } = buildCombinedPriceAlertEmail([item({}), item({ trackerId: 2, productName: 'Made-up mug', low: LOW })]);
    expect(text).toContain(`Why: ${both.context}`);
    expect(text).toContain(`Record: ${LOW.context}`);
    expect(html).toContain('15% below its usual $45.00');
  });
});
