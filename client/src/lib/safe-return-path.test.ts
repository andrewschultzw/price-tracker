import { describe, it, expect } from 'vitest';
import { safeReturnPath } from './safe-return-path';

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
