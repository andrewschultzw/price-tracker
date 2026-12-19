import { describe, it, expect, afterEach, vi } from 'vitest';
import { deleteWebPushDevice } from './api';

// Logging out gives up on the device delete after a timeout, which only works
// if the abort signal reaches fetch.

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('deleteWebPushDevice', () => {
  it('passes the abort signal to fetch', async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    await deleteWebPushDevice(7, controller.signal);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/web-push/subscriptions/7');
    expect(init.method).toBe('DELETE');
    expect(init.signal).toBe(controller.signal);
  });
});
