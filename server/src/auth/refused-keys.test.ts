import { beforeEach, describe, expect, it } from 'vitest';
import { _resetTriesForTests, giveBackTry, REFUSED_PER_WINDOW, takeTry, WINDOW_MS } from './refused-keys.js';

const NOW = 1_800_000_000_000;
const use = (ip: string | undefined, times = REFUSED_PER_WINDOW) => { for (let i = 0; i < times; i++) expect(takeTry(ip, NOW)).toBeNull(); };

describe('tries with an app key that does not work', () => {
  beforeEach(() => _resetTriesForTests());

  it('end after the limit, are said to be over once, and start again after the window', () => {
    use('203.0.114.1');
    expect(takeTry('203.0.114.1', NOW + 1000)).toEqual({ waitSeconds: WINDOW_MS / 1000 - 1, first: true });
    expect(takeTry('203.0.114.1', NOW + WINDOW_MS - 1)).toEqual({ waitSeconds: 1, first: false });
    expect(takeTry('203.0.114.1', NOW + WINDOW_MS)).toBeNull();
  });

  it('count per address: another one is free, and one IPv6 customer is one address', () => {
    use('203.0.114.1');
    expect(takeTry('203.0.114.2', NOW)).toBeNull();
    use('2001:db8:1:2::1');
    for (const same of ['2001:db8:1:2:3:4:5:6', '2001:0DB8:0001:0002::ffff', '2001:db8:1:2::1%eth0']) expect(takeTry(same, NOW), same).not.toBeNull();
    for (const other of ['2001:db8:1:3::1', '2001:db8::1:2:0:1', '::1']) expect(takeTry(other, NOW), other).toBeNull();
    // An IPv4 address in its IPv6 form is the IPv4 address.
    expect(takeTry('::ffff:203.0.114.1', NOW)).not.toBeNull();
    expect(takeTry('::ffff:203.0.114.3', NOW)).toBeNull();
  });

  it('are given back when the key works, and never below none', () => {
    giveBackTry('203.0.114.1');
    for (let i = 0; i < REFUSED_PER_WINDOW * 3; i++) {
      expect(takeTry('203.0.114.1', NOW)).toBeNull();
      giveBackTry('203.0.114.1');
    }
    giveBackTry('203.0.114.1');
    use('203.0.114.1');
    expect(takeTry('203.0.114.1', NOW)).not.toBeNull();
  });

  it('counts a call without a known address too', () => {
    use(undefined);
    expect(takeTry(undefined, NOW)).not.toBeNull();
  });
});
