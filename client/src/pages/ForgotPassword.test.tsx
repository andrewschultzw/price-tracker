import { describe, it, expect, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import ForgotPassword, { RESET_REQUESTED } from './ForgotPassword';
import * as api from '../api';

vi.mock('../api');

// Asking for a reset must not say whether an account exists. Made-up values only.

function httpError(status: number, message = 'nope'): api.HttpError {
  return Object.assign(new Error(message), { status });
}

function ask(email: string) {
  render(<MemoryRouter><ForgotPassword /></MemoryRouter>);
  fireEvent.change(screen.getByLabelText(/email/i), { target: { value: email } });
  fireEvent.click(screen.getByRole('button', { name: /ask for a reset/i }));
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('ForgotPassword', () => {
  it('sends the trimmed address and shows the same words whatever the answer', async () => {
    vi.mocked(api.requestPasswordReset).mockResolvedValue({ ok: true });
    ask('  pat@example.test  ');
    expect(await screen.findByRole('status')).toHaveTextContent(RESET_REQUESTED);
    expect(api.requestPasswordReset).toHaveBeenCalledWith('pat@example.test');
    // The form is gone, so the same request can't be fired again from here.
    expect(screen.queryByRole('button', { name: /ask for a reset/i })).not.toBeInTheDocument();
  });

  it('says to slow down on 429, and keeps the form', async () => {
    vi.mocked(api.requestPasswordReset).mockRejectedValue(httpError(429));
    ask('pat@example.test');
    expect(await screen.findByRole('alert')).toHaveTextContent(/too many requests/i);
    expect(screen.queryByText(RESET_REQUESTED)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /ask for a reset/i })).toBeEnabled();
  });

  it('asks for a valid address on 400, and gives a generic message otherwise', async () => {
    vi.mocked(api.requestPasswordReset).mockRejectedValueOnce(httpError(400));
    ask('pat@example.test');
    expect(await screen.findByRole('alert')).toHaveTextContent(/valid email/i);

    vi.mocked(api.requestPasswordReset).mockRejectedValueOnce(httpError(500, 'database is locked'));
    fireEvent.click(screen.getByRole('button', { name: /ask for a reset/i }));
    expect(await screen.findByText(/something went wrong/i)).toBeInTheDocument();
    expect(screen.queryByText(/database/i)).not.toBeInTheDocument();
  });
});
