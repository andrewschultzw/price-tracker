import { useEffect, useState } from 'react';
import { Link, NavLink } from 'react-router-dom';
import { getLastManyLinks } from '../api';
import { isOpen } from '../lib/many-links';
import type { ManyLinksGo } from '../types';

const MODES = [{ to: '/add', label: 'One link' }, { to: '/add/several', label: 'Several links' }];

/** The two ways to add: one link, or a list of them. */
export function AddModes() {
  return (
    <nav aria-label="Ways to add" className="inline-flex gap-1 p-1 mb-5 bg-surface border border-border rounded-lg">
      {MODES.map(({ to, label }) => (
        <NavLink
          key={to}
          to={to}
          end
          className={({ isActive }) => `px-3 py-1.5 rounded-md text-sm font-medium no-underline transition-colors ${
            isActive ? 'bg-primary text-white' : 'text-text-muted hover:text-text'
          }`}
        >
          {label}
        </NavLink>
      ))}
    </nav>
  );
}

/** On the page for one link: that several are still being added, and where to see them. */
export function LinksUnderWay() {
  const [go, setGo] = useState<ManyLinksGo | null>(null);
  useEffect(() => {
    let gone = false;
    getLastManyLinks()
      .then(r => { if (!gone) setGo(r.go); })
      // Only a pointer to the other page, which says so itself when it can't load.
      .catch(err => console.error('Could not look for links being added', err));
    return () => { gone = true; };
  }, []);

  if (!go || go.ended) return null;
  return (
    <p className="mb-5 text-sm text-text-muted bg-surface-hover rounded-lg px-3 py-2">
      Your list of links is still being added: {go.lines.filter(l => !isOpen(l)).length} of {go.lines.length} done.{' '}
      <Link to="/add/several" className="text-primary hover:underline">See how far it is</Link>
    </p>
  );
}
