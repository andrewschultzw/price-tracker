import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import FeedbackButton from './FeedbackButton';
import type { User } from '../types';

let mockUser: User | null = null;
vi.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: mockUser }) }));

// Made-up user only: this repo is public.
const user: User = {
  id: 1, email: 'pat@example.test', display_name: 'Pat', role: 'user', is_active: 1,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => { mockUser = null; });

describe('FeedbackButton', () => {
  it('renders nothing for a signed-out visitor, and reserves no room', () => {
    const { container } = render(<FeedbackButton />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the button and reserves room for it after itself when signed in', () => {
    mockUser = user;
    const { container } = render(<FeedbackButton />);
    const button = screen.getByRole('button', { name: 'Feedback' });
    expect(button.className).toContain('fixed');
    const spacer = screen.getByTestId('feedback-button-spacer');
    expect(spacer).toHaveAttribute('aria-hidden', 'true');
    expect(spacer.className).toMatch(/\bh-\d+\b/);
    expect(container.lastElementChild).toBe(spacer);
  });
});
