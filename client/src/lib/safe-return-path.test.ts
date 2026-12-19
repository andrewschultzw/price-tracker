import { describe, it, expect } from 'vitest';
import { safeReturnPath, loginUrlReturningTo, returnPathAfterLogin } from './safe-return-path';

describe('safeReturnPath', () => {
  it.each([
    '/',
    '/deals',
    '/savings',
    '/p/some-product-abc123',
    '/share?url=https%3A%2F%2Fexample.com%2Fx',
    '/?filter=errors',
    '/tracker/5#history',
  ])('allows the in-app path %s', path => {
    expect(safeReturnPath(path)).toBe(path);
  });

  it.each([
    ['protocol-relative', '//evil.example'],
    ['protocol-relative with path', '//evil.example/deals'],
    ['absolute https', 'https://evil.example/'],
    ['absolute http', 'http://evil.example/'],
    ['javascript scheme', 'javascript:alert(1)'],
    ['no leading slash', 'deals'],
    ['empty', ''],
    ['backslash after slash', '/\\evil.example'],
    ['leading backslash', '\\\\evil.example'],
    ['backslash later in path', '/deals\\..\\x'],
    ['tab hiding a second slash', '/\t/evil.example'],
    ['newline hiding a second slash', '/\n/evil.example'],
    ['carriage return', '/\r/evil.example'],
    ['NUL', '/de\u0000als'],
  ])('refuses %s', (_name, value) => {
    expect(safeReturnPath(value)).toBe('/');
  });

  it.each([[undefined], [null], [42], [{}], [['/deals']]])('refuses non-string %j', value => {
    expect(safeReturnPath(value)).toBe('/');
  });

  it('uses the given fallback', () => {
    expect(safeReturnPath('//evil.example', '/dashboard')).toBe('/dashboard');
  });
});

describe('loginUrlReturningTo', () => {
  it.each([
    ['/buy/made-up-token', '/login?next=%2Fbuy%2Fmade-up-token'],
    ['/share?url=https%3A%2F%2Fexample.com%2Fx', '/login?next=%2Fshare%3Furl%3Dhttps%253A%252F%252Fexample.com%252Fx'],
    ['/settings', '/login?next=%2Fsettings'],
  ])('carries %s', (here, url) => {
    expect(loginUrlReturningTo(here)).toBe(url);
  });

  it.each([
    ['the home page', '/'],
    ['the login page', '/login'],
    ['the login page with a next', '/login?next=%2Fsettings'],
    ['a protocol-relative path', '//evil.example/x'],
    ['a backslash path', '/\\evil.example'],
    ['nothing', ''],
  ])('carries nothing for %s', (_label, here) => {
    expect(loginUrlReturningTo(here)).toBe('/login');
  });

  it('round-trips through returnPathAfterLogin', () => {
    const here = '/share?url=https%3A%2F%2Fexample.com%2Fx&title=a%20b';
    const url = loginUrlReturningTo(here);
    expect(returnPathAfterLogin(undefined, url.slice(url.indexOf('?')))).toBe(here);
  });
});

describe('returnPathAfterLogin', () => {
  it('prefers router state from our own links', () => {
    expect(returnPathAfterLogin('/deals', '?next=%2Fsettings')).toBe('/deals');
  });

  it('else uses ?next=', () => {
    expect(returnPathAfterLogin(undefined, '?next=%2Fbuy%2Fmade-up-token')).toBe('/buy/made-up-token');
  });

  it('falls back to ?next= when the state is refused', () => {
    expect(returnPathAfterLogin('//evil.example', '?next=%2Fsettings')).toBe('/settings');
  });

  it.each([
    ['an absolute URL', '?next=https%3A%2F%2Fevil.example%2F'],
    ['a protocol-relative URL', '?next=%2F%2Fevil.example'],
    ['a backslash path', '?next=%2F%5Cevil.example'],
    ['a tab hiding a second slash', '?next=%2F%09%2Fevil.example'],
    ['a javascript: URL', '?next=javascript%3Aalert(1)'],
    ['the login page (no loop)', '?next=%2Flogin%3Fnext%3D%252Fsettings'],
    ['the bare login page', '?next=%2Flogin'],
    ['no next', ''],
    ['an empty next', '?next='],
  ])('goes home for %s', (_label, search) => {
    expect(returnPathAfterLogin(undefined, search)).toBe('/');
  });

  it.each([
    ['dot segments', '/./login'],
    ['a parent segment', '/x/../login'],
    ['an escaped dot segment', '/x/%2E%2E/login'],
    ['upper case', '/LOGIN'],
    ['an escaped letter', '/%6Cogin'],
    ['a trailing slash and query', '/login/?next=%2Fsettings'],
    ['several trailing slashes', '/login//'],
  ])('does not come back to the login page written another way (%s)', (_label, path) => {
    expect(returnPathAfterLogin(path, '')).toBe('/');
    expect(returnPathAfterLogin(undefined, `?next=${encodeURIComponent(path)}`)).toBe('/');
    expect(loginUrlReturningTo(path)).toBe('/login');
  });

  it('comes back to a page whose path has a malformed escape (the router still routes it)', () => {
    expect(returnPathAfterLogin(undefined, `?next=${encodeURIComponent('/p/50%-off')}`)).toBe('/p/50%-off');
    expect(loginUrlReturningTo('/p/50%-off')).toBe(`/login?next=${encodeURIComponent('/p/50%-off')}`);
  });

  it('does not take /login-like pages for the login page', () => {
    expect(returnPathAfterLogin(undefined, '?next=%2Flogins-help')).toBe('/logins-help');
  });
});
