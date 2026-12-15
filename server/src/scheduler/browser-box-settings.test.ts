import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { logger } from '../logger.js';
import {
  browserBoxSettings,
  logBrowserBoxSettings,
  _resetBrowserBoxWarningsForTests,
} from './browser-box.js';

// All values are made up.
const TOKEN_SHA = 'a'.repeat(64);

let warn: ReturnType<typeof vi.spyOn>;
let info: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  _resetBrowserBoxWarningsForTests();
  warn = vi.spyOn(logger, 'warn').mockImplementation(() => undefined as never);
  info = vi.spyOn(logger, 'info').mockImplementation(() => undefined as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function warnings(): string[] {
  return warn.mock.calls.map(c => String(c[1]));
}

describe('BROWSER_BOX_ENABLED', () => {
  it('is on only for exactly "true"', () => {
    expect(browserBoxSettings({ BROWSER_BOX_ENABLED: 'true', BROWSER_BOX_TOKEN_SHA256: TOKEN_SHA }).enabled).toBe(true);
    expect(browserBoxSettings({ BROWSER_BOX_ENABLED: 'false' }).enabled).toBe(false);
    expect(browserBoxSettings({}).enabled).toBe(false);
    expect(browserBoxSettings({ BROWSER_BOX_ENABLED: '' }).enabled).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each(['True', 'TRUE', '1', 'yes', 'on', ' true'])('warns that %j is not true or false, and stays off', value => {
    const s = browserBoxSettings({ BROWSER_BOX_ENABLED: value, BROWSER_BOX_TOKEN_SHA256: TOKEN_SHA });
    expect(s.enabled).toBe(false);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({ name: 'BROWSER_BOX_ENABLED', value });
  });

  it('warns once, not on every tick', () => {
    browserBoxSettings({ BROWSER_BOX_ENABLED: 'yes' });
    browserBoxSettings({ BROWSER_BOX_ENABLED: 'yes' });
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('BROWSER_BOX_HOSTS', () => {
  it('keeps bare host names, lowercased and without www.', () => {
    const s = browserBoxSettings({ BROWSER_BOX_HOSTS: 'Store.example, www.shop.example' });
    expect([...s.hosts].sort()).toEqual(['shop.example', 'store.example']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('warns about entries that are URLs or carry a path or port, and leaves them out', () => {
    const s = browserBoxSettings({
      BROWSER_BOX_HOSTS: 'store.example,https://www.shop.example,mart.example/,outlet.example:443',
    });
    expect([...s.hosts]).toEqual(['store.example']);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatchObject({
      name: 'BROWSER_BOX_HOSTS',
      ignored: ['https://www.shop.example', 'mart.example/', 'outlet.example:443'],
    });
  });

  it('never adds an empty host, which would match sellers whose URL does not parse', () => {
    const s = browserBoxSettings({ BROWSER_BOX_HOSTS: 'www.,store.example' });
    expect([...s.hosts]).toEqual(['store.example']);
  });

  it('does not log credentials typed into an ignored entry', () => {
    const s = browserBoxSettings({
      BROWSER_BOX_HOSTS: 'https://someone:hunter2@store.example/,https://u:p@ss/w0rd@shop.example,token@mart.example',
    });
    expect([...s.hosts]).toEqual([]);
    const logged = JSON.stringify(warn.mock.calls[0][0]);
    for (const secret of ['hunter2', 'someone', 'p@ss', 'w0rd', 'token']) {
      expect(logged).not.toContain(secret);
    }
    expect(warn.mock.calls[0][0]).toMatchObject({ ignored: ['store.example/', 'shop.example', 'mart.example'] });
  });
});

describe('logBrowserBoxSettings', () => {
  it('logs once whether the patient browser is on, with its hosts and no secrets', () => {
    logBrowserBoxSettings({
      BROWSER_BOX_ENABLED: 'true',
      BROWSER_BOX_TOKEN_SHA256: TOKEN_SHA,
      BROWSER_BOX_HOSTS: 'store.example',
      BROWSER_BOX_ALLOWED_IP: '192.0.2.10',
      BROWSER_BOX_VIEW_URL: 'https://view.example/vnc',
    });
    expect(info).toHaveBeenCalledTimes(1);
    const [ctx, msg] = info.mock.calls[0];
    expect(msg).toBe('Patient browser settings');
    expect(ctx).toMatchObject({
      enabled: true,
      hosts: ['store.example'],
      window: '8-22',
      timeZone: 'America/Chicago',
      allowedIp: 'set',
      viewUrl: 'set',
    });
    const logged = JSON.stringify(ctx);
    expect(logged).not.toContain(TOKEN_SHA);
    expect(logged).not.toContain('192.0.2.10');
    expect(logged).not.toContain('view.example');
  });

  it('reports off, after the warning that says why', () => {
    logBrowserBoxSettings({ BROWSER_BOX_ENABLED: 'TRUE', BROWSER_BOX_HOSTS: 'store.example' });
    expect(info.mock.calls[0][0]).toMatchObject({ enabled: false, hosts: ['store.example'] });
    expect(warnings()).toContain('Ignoring invalid patient-browser setting; staying off');
  });

  it('reports a missing host list as empty', () => {
    logBrowserBoxSettings({ BROWSER_BOX_ENABLED: 'true', BROWSER_BOX_TOKEN_SHA256: TOKEN_SHA });
    expect(info.mock.calls[0][0]).toMatchObject({ enabled: true, hosts: [], allowedIp: 'not set', viewUrl: 'not set' });
  });
});
