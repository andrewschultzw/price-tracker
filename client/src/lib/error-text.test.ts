import { afterEach, describe, expect, it, vi } from 'vitest';
import { errorText, GENERIC_ERROR, replyText, SessionExpiredError } from './error-text';
import { createProject, createTracker, getMyInvites, getCommunityDeals, login, requestPasswordReset } from '../api';

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

/** The server's validation reply (zod's flatten()). */
const refused = (...fields: string[]) => ({
  error: { formErrors: [], fieldErrors: Object.fromEntries(fields.map(f => [f, ['Invalid input']])) },
});

describe('replyText', () => {
  it('names each refused field in plain words, once', () => {
    expect(replyText(refused('threshold_price'), 400)).toBe('The target price must be more than 0.');
    expect(replyText(refused('email', 'password'), 400))
      .toBe('Enter a valid email address. The password needs at least 8 characters.');
  });

  it("a field it doesn't know, or none, gets a general sentence", () => {
    for (const body of [refused('surprise'), refused(), refused('toString'), { error: { formErrors: ['x'] } }, { error: ['x'] }]) {
      expect(replyText(body, 400)).toMatch(/isn't valid/);
    }
  });

  it('a code becomes a sentence, with the refused fields when the reply has them', () => {
    expect(replyText({ error: 'invalid_body' }, 400)).toMatch(/isn't valid/);
    expect(replyText({ error: 'invalid_body', details: refused('target_total').error }, 400)).toBe('The target must be more than 0.');
    expect(replyText({ error: 'already_member' }, 409)).toBe('That item is already in this project.');
  });

  it("reads the purchase routes' shape too (zod's format())", () => {
    const details = { _errors: [], quantity: { _errors: ['Too small'] }, purchased_at: { _errors: ['Invalid'] } };
    expect(replyText({ error: 'invalid body', details }, 400)).toBe('The quantity must be at least 1. Enter a valid date.');
    expect(replyText({ error: 'invalid body', details: { _errors: ['x'] } }, 400)).toMatch(/isn't valid/);
  });

  it('never shows a note meant for programs, but logs it', () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(replyText({ error: 'Invalid cooldown for discord_cooldown_hours — must be a non-negative integer' }, 400)).toMatch(/isn't valid/);
    expect(replyText({ error: 'purchase not found' }, 404)).toMatch(/isn't here any more/);
    expect(replyText({ error: 'intent state changed; please reload' }, 409)).toMatch(/changed in the meantime/);
    expect(logged).toHaveBeenCalledTimes(3);
    expect(replyText({ error: 'seller not found' }, 404)).toMatch(/store isn't on this item/);
  });

  it.each([
    ['Tracker not found', /^That item isn't here any more/],
    ['Tracker URL not found', /^That store isn't on this item any more/],
    ['Cannot delete the last remaining seller for a tracker', /^An item needs at least one store\.$/],
    ['Could not delete seller', /^Couldn't remove that store\. Try again\.$/],
    ['Token not found', /^That key isn't here any more\.$/],
    ['Recipient email is required', /^Enter an email address first\.$/],
  ])("the server's %j is said in the page's words", (error, said) => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(replyText({ error }, 400)).toMatch(said);
  });

  it("keeps the server's own sentence, and goes by the status when there is none", () => {
    expect(replyText({ error: 'Email already registered' }, 409)).toBe('Email already registered');
    expect(replyText({}, 502)).toMatch(/server had a problem/);
    expect(replyText(null, 429)).toMatch(/Too many requests/);
    expect(replyText({}, 418)).toBe(GENERIC_ERROR);
  });
});

describe('errorText', () => {
  it("shows an Error's own sentence, without \"Error:\"", () => {
    expect(errorText(new Error('Email already registered'))).toBe('Email already registered');
  });

  it('shows nothing once the session is over', () => {
    expect(errorText(new SessionExpiredError())).toBeNull();
  });

  it("logs and replaces anything not written for people", () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    for (const err of [new TypeError('x is undefined'), new SyntaxError('Unexpected token <'), 'oops', undefined]) {
      expect(errorText(err)).toBe(GENERIC_ERROR);
    }
    expect(logged).toHaveBeenCalledTimes(4);
  });
});

describe('the API client throws plain sentences', () => {
  const reply = (status: number, body: unknown) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status })));

  it.each([
    ['a signed-in call', () => createTracker({ name: 'Made-up kettle', url: 'https://shop.example/k', threshold_price: 0 })],
    ['signing in', () => login('a@example.com', 'x')],
    ['a public call', () => requestPasswordReset('a@example.com')],
    ['a call with its own status handling', () => getMyInvites()],
  ])('%s refused by validation never says "[object Object]"', async (_label, call) => {
    reply(400, refused('threshold_price'));
    await expect(call()).rejects.toMatchObject({ message: 'The target price must be more than 0.', status: 400 });
  });

  it('a project refused by validation says what is wrong', async () => {
    reply(400, { error: 'invalid_body', details: refused('target_total').error });
    await expect(createProject({ name: 'Made-up desk', target_total: 0 })).rejects.toThrow('The target must be more than 0.');
  });

  it.each([
    ['a signed-in call', () => getMyInvites()],
    ['signing in', () => login('a@example.com', 'x')],
    ['a public page', () => getCommunityDeals()],
  ])('%s that gets no reply says the server could not be reached', async (_label, call) => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch'); }));
    const err = await call().then(() => null, e => e);
    expect(errorText(err)).toBe("Couldn't reach the server. Check your connection and try again.");
    expect(err.status).toBeUndefined();
  });
});
