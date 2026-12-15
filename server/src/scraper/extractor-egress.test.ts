import { describe, it, expect, vi } from 'vitest';

vi.mock('../logger.js', () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
// No page may be loaded for a refused URL.
const { launch } = vi.hoisted(() => ({
  launch: vi.fn(async () => { throw new Error('the browser must not be launched'); }),
}));
vi.mock('playwright', () => ({ chromium: { launch } }));

import { extractPrice } from './extractor.js';
import { EgressBlockedError, PUBLIC_ONLY } from '../net/egress.js';

describe('extractPrice refuses before loading anything', () => {
  it.each([
    'file:///etc/passwd',
    'http://127.0.0.1:3100/api/settings',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::ffff:192.168.1.1]/',
  ])('%s (default policy: public only)', async url => {
    await expect(extractPrice(url)).rejects.toBeInstanceOf(EgressBlockedError);
    await expect(extractPrice(url, '.price', { policy: PUBLIC_ONLY })).rejects.toBeInstanceOf(EgressBlockedError);
    expect(launch).not.toHaveBeenCalled();
  });

  it('refuses file: even for the admin', async () => {
    await expect(extractPrice('file:///etc/passwd', null, { policy: { allowPrivate: true } }))
      .rejects.toBeInstanceOf(EgressBlockedError);
    expect(launch).not.toHaveBeenCalled();
  });
});
