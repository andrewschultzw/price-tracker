import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { SafeLink, LinkedText, safeHttpUrl } from './SafeLink';

// All URLs are made up.

describe('safeHttpUrl', () => {
  it('accepts http and https only', () => {
    expect(safeHttpUrl('https://shop.example/p/1')).toBe('https://shop.example/p/1');
    expect(safeHttpUrl('http://shop.example/')).toBe('http://shop.example/');
    expect(safeHttpUrl('  https://shop.example/a b ')).toBe('https://shop.example/a%20b');
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    'mailto:someone@example.com',
    'file:///etc/passwd',
    'https://shop.example@evil.example/',
    'https://user:pass@shop.example/',
    'https://evil.example\\@shop.example/',
    '/relative/path',
    '//shop.example/p/1',
    'shop.example/p/1',
    '',
    null,
    undefined,
    42,
  ])('refuses %j', value => {
    expect(safeHttpUrl(value)).toBeNull();
  });
});

describe('SafeLink', () => {
  it('opens an http(s) URL in a new tab without an opener or referrer', () => {
    render(<SafeLink href="https://shop.example/p/1">Widget</SafeLink>);
    const a = screen.getByRole('link', { name: 'Widget' });
    expect(a).toHaveAttribute('href', 'https://shop.example/p/1');
    expect(a).toHaveAttribute('target', '_blank');
    expect(a).toHaveAttribute('rel', 'noopener noreferrer');
  });

  it('shows the URL itself when there is no label', () => {
    render(<SafeLink href="https://shop.example/p/1" />);
    expect(screen.getByRole('link', { name: 'https://shop.example/p/1' })).toBeInTheDocument();
  });

  it('leaves a javascript: URL as plain text, never a link', () => {
    const { container } = render(<SafeLink href="javascript:alert(1)" />);
    expect(screen.queryByRole('link')).toBeNull();
    expect(container.querySelector('a')).toBeNull();
    expect(container).toHaveTextContent('javascript:alert(1)');
  });

  it('can keep a click from reaching a clickable parent (a card)', () => {
    const parent = vi.fn();
    render(
      <div onClick={parent}>
        <SafeLink href="https://shop.example/p/1" stopPropagation>Widget</SafeLink>
      </div>,
    );
    fireEvent.click(screen.getByRole('link', { name: 'Widget' }));
    expect(parent).not.toHaveBeenCalled();
  });
});

describe('LinkedText', () => {
  it('turns http(s) URLs inside text into links and keeps the rest as text', () => {
    const { container } = render(
      <LinkedText text="See https://shop.example/p/1. Or http://other.example/x?y=1 instead" />,
    );
    const links = screen.getAllByRole('link');
    expect(links.map(a => a.getAttribute('href'))).toEqual(['https://shop.example/p/1', 'http://other.example/x?y=1']);
    expect(container).toHaveTextContent('See https://shop.example/p/1. Or http://other.example/x?y=1 instead');
  });

  it('leaves a closing bracket that belongs to the sentence out of the link', () => {
    render(<LinkedText text="(details at https://shop.example/help)" />);
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://shop.example/help');
  });

  it('keeps a bracket that is part of the URL', () => {
    render(<LinkedText text="https://wiki.example/Thing_(tool) is the page" />);
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://wiki.example/Thing_(tool)');
  });

  it('never links javascript:, data: or other schemes', () => {
    const text = 'javascript:alert(1) data:text/html,<b>x</b> mailto:someone@example.com';
    const { container } = render(<LinkedText text={text} />);
    expect(container.querySelector('a')).toBeNull();
    expect(container).toHaveTextContent(text);
  });

  it('does not link a URL whose visible host is not where it goes (user@host)', () => {
    const { container } = render(<LinkedText text="Go to https://shop.example@evil.example/deal now" />);
    expect(container.querySelector('a')).toBeNull();
  });

  it('skips a bare scheme and still links what follows', () => {
    render(<LinkedText text='Quoted "https://" then https://shop.example/x' />);
    expect(screen.getAllByRole('link').map(a => a.getAttribute('href'))).toEqual(['https://shop.example/x']);
  });

  it('copes with a long run of unmatched brackets quickly', () => {
    const text = `https://shop.example/x${')'.repeat(20000)}`;
    const t0 = performance.now();
    render(<LinkedText text={text} />);
    expect(performance.now() - t0).toBeLessThan(1000);
    expect(screen.getByRole('link')).toHaveAttribute('href', 'https://shop.example/x');
  });

  it('renders plain text untouched', () => {
    const { container } = render(<LinkedText text="No links here." />);
    expect(container.querySelector('a')).toBeNull();
    expect(container).toHaveTextContent('No links here.');
  });
});
