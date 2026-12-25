import { describe, expect, it } from 'vitest';
import { quietName } from './quiet-name.js';
import { sameShop } from './same-shop.js';

describe('sameShop', () => {
  it.each([
    ['https://shop.example/a', 'https://www.shop.example/b'],
    ['https://shop.example/a', 'https://m.shop.example/a'],
    ['https://SHOP.example/a', 'https://mobile.shop.example./a'],
    ['http://shop.example/a', 'https://shop.example/a'],
    ['https://m.com/a', 'https://www.m.com/a'],
    ['https://amzn.to/x', 'https://www.amazon.de/dp/B0TESTAAAA'],
    ['https://amzn.eu/x', 'https://www.amazon.co.uk/dp/B0TESTAAAA'],
    ['https://a.co/x', 'https://smile.amazon.com/dp/B0TESTAAAA'],
  ])('%s and %s are one shop', (a, b) => {
    expect([sameShop(a, b), sameShop(b, a)]).toEqual([true, true]);
  });

  it.each([
    ['https://shop.example/a', 'https://other.example/a'],
    ['https://shop.example/a', 'https://shop.example.other.example/a'],
    ['https://shop.example/a', 'https://notshop.example/a'],
    ['https://m.com/a', 'https://com/a'],
    ['https://amzn.to/x', 'https://notamazon.com/x'],
    ['https://amzn.to/x', 'https://amazon.com.other.example/x'],
    ['https://amzn.to/x', 'https://amazon.com@other.example/x'],
    ['https://shop.example/a', 'about:blank'],
    ['https://shop.example/a', 'chrome-error://chromewebdata/'],
    ['about:blank', 'about:blank'],
    ['data:text/html,x', 'data:text/html,x'],
    ['file:///a', 'file:///a'],
    ['', ''],
  ])('%s and %s are not', (a, b) => {
    expect([sameShop(a, b), sameShop(b, a)]).toEqual([false, false]);
  });
});

describe('quietName', () => {
  it.each([
    ['Lamp, 10" (LX_20) & shade - 50% off #2', 'Lamp, 10" (LX_20) & shade - 50% off #2'],
    ['@everyone Lamp', 'everyone Lamp'],
    ['<@123> <@&4> <#5> <:pic:6> <a:pic:7> <b>Lamp</b>', 'Lamp'],
    ['[Lamp](https://x.example/a) ![pic](https://x.example/b)', 'Lamp pic'],
    ['Lamp https://x.example/a?b=1 now', 'Lamp now'],
    ['**Lamp** __big__ ~~old~~ `code` ||hidden|| _it_', 'Lamp big old code hidden it'],
    ['# Lamp', 'Lamp'],
    ['- Lamp', 'Lamp'],
    ['  Lampe\n für  Büro ', 'Lampe für Büro'],
    ['Your account is locked: https*://x.example/login', 'Your account is locked:'],
    ['Lamp htt`ps://x.example now', 'Lamp now'],
    ['Lamp www.x.example ftp://x.example tel:123 mailto:a@x.example', 'Lamp'],
    ['Lamp [a[b](https://x.example)](https://y.example)', 'Lamp ab'],
    ['5https://x.example/a x_https://x.example/b //x.example/c Lamp', 'Lamp'],
    ['Lamp x.example/login sms:123', 'Lamp'],
    ['Lamp by bob@x.example', 'Lamp by bob x.example'],
    ['#1 Lamp', '#1 Lamp'],
    ['Cordless Tel: 3m', 'Cordless Tel: 3m'],
    ['## - Lamp', 'Lamp'],
    ['Cable USB-A/USB-C 1.5/2 m, 3.5mm', 'Cable USB-A/USB-C 1.5/2 m, 3.5mm'],
    ['@ <> **', ''],
  ])('%j becomes %j', (title, name) => {
    expect(quietName(title)).toBe(name);
  });

  it('does not work its way through an endless title', () => {
    const start = Date.now();
    expect(quietName('['.repeat(5_000_000)).length).toBeLessThanOrEqual(2_000);
    expect(Date.now() - start).toBeLessThan(1_000);
  });
});
