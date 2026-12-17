import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent, within, cleanup } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import AgentKeysPanel from './AgentKeysPanel';
import Admin from '../pages/Admin';
import * as api from '../api';

vi.mock('../api');

// Made-up values only: this repo is public. The "key" below is a placeholder
// string built at runtime, not anything that looks like a real key.
const FAKE_KEY = ['ptfa', 'made-up-placeholder-for-tests'].join('_');

function summary(over: Partial<api.AgentKeySummary> = {}): api.AgentKeySummary {
  return { id: 1, prefix: 'ptfa_abc', created_at: '2026-12-01T10:00:00.000Z', last_used_at: null, revoked_at: null, ...over };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(api.listAgentKeys).mockResolvedValue([]);
  vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
});

describe('AgentKeysPanel', () => {
  it('shows Loading, then the empty state', async () => {
    let resolve!: (v: api.AgentKeySummary[]) => void;
    vi.mocked(api.listAgentKeys).mockReturnValue(new Promise(r => { resolve = r; }));
    render(<AgentKeysPanel />);
    expect(screen.getByText('Loading...')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create agent key' })).toBeDisabled();
    resolve([]);
    await screen.findByText('No agent keys yet.');
    expect(screen.getByRole('button', { name: 'Create agent key' })).toBeEnabled();
  });

  it('lists keys with prefix, dates and status, and Revoke only on active ones', async () => {
    vi.mocked(api.listAgentKeys).mockResolvedValue([
      summary({ id: 2, prefix: 'ptfa_def', last_used_at: '2026-12-02T10:00:00.000Z' }),
      summary({ id: 1, revoked_at: '2026-12-03T10:00:00.000Z' }),
    ]);
    render(<AgentKeysPanel />);
    const rows = await screen.findAllByTestId('agent-key');
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText('ptfa_def…')).toBeInTheDocument();
    expect(within(rows[0]).getByText('Active')).toBeInTheDocument();
    expect(within(rows[0]).queryByText('last used never')).not.toBeInTheDocument();
    expect(within(rows[0]).getByRole('button', { name: 'Revoke' })).toBeInTheDocument();
    expect(within(rows[1]).getByText(/^Revoked/)).toBeInTheDocument();
    expect(within(rows[1]).getByText('last used never')).toBeInTheDocument();
    expect(within(rows[1]).queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });

  it('shows a new key once, with the warning and a copy button; it is gone after Done and on reload', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    vi.mocked(api.createAgentKey).mockResolvedValue({ id: 3, prefix: FAKE_KEY.slice(0, 8), key: FAKE_KEY });
    render(<AgentKeysPanel />);
    await screen.findByText('No agent keys yet.');
    vi.mocked(api.listAgentKeys).mockResolvedValue([summary({ id: 3, prefix: FAKE_KEY.slice(0, 8) })]);

    fireEvent.click(screen.getByRole('button', { name: 'Create agent key' }));
    expect(await screen.findByTestId('agent-key-value')).toHaveTextContent(FAKE_KEY);
    const box = screen.getByTestId('agent-key-created');
    expect(box).toHaveTextContent("It won't be shown again. Store it with secret set pricetracker.feedback_agent_key in gbadmin's terminal.");
    await screen.findAllByTestId('agent-key');

    fireEvent.click(within(box).getByRole('button', { name: 'Copy' }));
    await within(box).findByText('Copied.');
    expect(writeText).toHaveBeenCalledWith(FAKE_KEY);

    fireEvent.click(within(box).getByRole('button', { name: 'Done' }));
    expect(screen.queryByTestId('agent-key-created')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(FAKE_KEY);

    // A reload (a fresh mount) only has the list, which never carries the key.
    cleanup();
    render(<AgentKeysPanel />);
    await screen.findAllByTestId('agent-key');
    expect(screen.queryByTestId('agent-key-created')).not.toBeInTheDocument();
    expect(document.body.textContent).not.toContain(FAKE_KEY);
  });

  it('says so when copying fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) }, configurable: true });
    vi.mocked(api.createAgentKey).mockResolvedValue({ id: 3, prefix: FAKE_KEY.slice(0, 8), key: FAKE_KEY });
    render(<AgentKeysPanel />);
    await screen.findByText('No agent keys yet.');
    fireEvent.click(screen.getByRole('button', { name: 'Create agent key' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Copy' }));
    await screen.findByText('Could not copy. Select the key and copy it.');
  });

  it('revokes after a confirm, and does nothing when the confirm is cancelled', async () => {
    vi.mocked(api.listAgentKeys).mockResolvedValue([summary()]);
    vi.mocked(api.revokeAgentKey).mockResolvedValue(summary({ revoked_at: '2026-12-03T10:00:00.000Z' }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    render(<AgentKeysPanel />);
    const revoke = await screen.findByRole('button', { name: 'Revoke' });

    fireEvent.click(revoke);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(api.revokeAgentKey).not.toHaveBeenCalled();

    vi.mocked(api.listAgentKeys).mockResolvedValue([summary({ revoked_at: '2026-12-03T10:00:00.000Z' })]);
    fireEvent.click(revoke);
    await waitFor(() => expect(api.revokeAgentKey).toHaveBeenCalledWith(1));
    await screen.findByText(/^Revoked/);
    expect(screen.queryByRole('button', { name: 'Revoke' })).not.toBeInTheDocument();
  });

  it('disables Create at 3 active keys and says why', async () => {
    vi.mocked(api.listAgentKeys).mockResolvedValue([summary({ id: 1 }), summary({ id: 2 }), summary({ id: 3 }), summary({ id: 4, revoked_at: '2026-12-03T10:00:00.000Z' })]);
    render(<AgentKeysPanel />);
    await screen.findAllByTestId('agent-key');
    expect(screen.getByRole('button', { name: 'Create agent key' })).toBeDisabled();
    expect(screen.getByText(/At most 3 keys can be active/)).toBeInTheDocument();
  });

  it('on a 409 from create, shows the limit message and reloads the list', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listAgentKeys).mockResolvedValue([summary({ id: 1 }), summary({ id: 2 })]);
    render(<AgentKeysPanel />);
    await screen.findAllByTestId('agent-key');
    // Another tab made a third key meanwhile.
    vi.mocked(api.listAgentKeys).mockResolvedValue([summary({ id: 1 }), summary({ id: 2 }), summary({ id: 3 })]);
    vi.mocked(api.createAgentKey).mockRejectedValue(Object.assign(new Error('server text'), { status: 409 }));
    fireEvent.click(screen.getByRole('button', { name: 'Create agent key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('At most 3 keys can be active. Revoke one to create another.');
    expect(screen.queryByText(/could not be created/)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getAllByTestId('agent-key')).toHaveLength(3));
    expect(screen.getByRole('button', { name: 'Create agent key' })).toBeDisabled();
  });

  it('shows load, create and revoke errors without the raw error, and retries a load', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listAgentKeys).mockRejectedValueOnce(new Error('db exploded'));
    render(<AgentKeysPanel />);
    await screen.findByText(/Something went wrong loading agent keys/);
    expect(screen.queryByText(/db exploded/)).not.toBeInTheDocument();

    vi.mocked(api.listAgentKeys).mockResolvedValue([summary()]);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findAllByTestId('agent-key');

    vi.mocked(api.createAgentKey).mockRejectedValue(new Error('At most 3 agent keys can be active. Revoke one first.'));
    fireEvent.click(screen.getByRole('button', { name: 'Create agent key' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The key could not be created. Please try again.');
    expect(screen.queryByTestId('agent-key-created')).not.toBeInTheDocument();

    vi.spyOn(window, 'confirm').mockReturnValue(true);
    vi.mocked(api.revokeAgentKey).mockRejectedValue(new Error('boom'));
    fireEvent.click(screen.getByRole('button', { name: 'Revoke' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('The key could not be revoked. Please try again.'));
  });
});

describe('Admin feedback tab: agent keys panel', () => {
  beforeEach(() => {
    vi.mocked(api.getUsers).mockResolvedValue([]);
    vi.mocked(api.getInvites).mockResolvedValue([]);
    vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
    vi.mocked(api.listAdminFeedback).mockResolvedValue({
      counts: { submitted: 0, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 }, total: 0, items: [],
    });
  });

  it('keeps a just-created key through opening an inbox item and coming back', async () => {
    vi.mocked(api.listAdminFeedback).mockResolvedValue({
      counts: { submitted: 1, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 },
      total: 1,
      items: [{ id: 7, status: 'submitted', preview: 'Made-up feedback.', created_at: '2026-12-01T10:00:00.000Z', page_path: null, submitter: 'Pat Example' }],
    });
    vi.mocked(api.getAdminFeedback).mockReturnValue(new Promise(() => {}));
    vi.mocked(api.createAgentKey).mockResolvedValue({ id: 3, prefix: FAKE_KEY.slice(0, 8), key: FAKE_KEY });
    render(<MemoryRouter initialEntries={['/admin?tab=feedback']}><Admin /></MemoryRouter>);
    // The button is disabled until the key list has loaded: a click before then does nothing.
    const createButton = await screen.findByRole('button', { name: 'Create agent key' });
    await waitFor(() => expect(createButton).toBeEnabled());
    fireEvent.click(createButton);
    expect(await screen.findByTestId('agent-key-value')).toHaveTextContent(FAKE_KEY);

    fireEvent.click(await screen.findByTestId('inbox-item').then(li => within(li).getByRole('button')));
    await waitFor(() => expect(api.getAdminFeedback).toHaveBeenCalledWith(7));
    expect(screen.queryByRole('heading', { name: 'Agent keys' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /All feedback/ }));
    expect(await screen.findByTestId('agent-key-value')).toHaveTextContent(FAKE_KEY);
    expect(api.createAgentKey).toHaveBeenCalledTimes(1);
  });

  it('shows under the inbox list, not on an open item or other tabs', async () => {
    vi.mocked(api.getAdminFeedback).mockReturnValue(new Promise(() => {}));
    const { unmount } = render(<MemoryRouter initialEntries={['/admin?tab=feedback']}><Admin /></MemoryRouter>);
    await screen.findByRole('heading', { name: 'Agent keys' });
    unmount();

    const detail = render(<MemoryRouter initialEntries={['/admin?tab=feedback&id=7']}><Admin /></MemoryRouter>);
    await waitFor(() => expect(api.getAdminFeedback).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Agent keys' })).not.toBeInTheDocument();
    detail.unmount();

    render(<MemoryRouter initialEntries={['/admin']}><Admin /></MemoryRouter>);
    await waitFor(() => expect(api.getUsers).toHaveBeenCalled());
    expect(screen.queryByRole('heading', { name: 'Agent keys' })).not.toBeInTheDocument();
  });
});
