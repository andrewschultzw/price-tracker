import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import Admin from './Admin';
import FeedbackInbox from '../components/FeedbackInbox';
import * as api from '../api';

vi.mock('../api');

// Made-up feedback only: this repo is public.
const COUNTS: api.FeedbackCounts = { submitted: 2, approved: 0, in_progress: 0, not_planned: 0, fixed: 0 };

function listItem(over: Partial<api.AdminFeedbackListItem> = {}): api.AdminFeedbackListItem {
  return {
    id: 7, status: 'submitted', preview: 'The chart is cut off on small screens.',
    created_at: '2026-12-01T10:00:00.000Z', page_path: '/trackers/1', submitter: 'Alice Example', ...over,
  };
}

function detail(over: Partial<api.AdminFeedbackDetail> = {}): api.AdminFeedbackDetail {
  return {
    id: 7, message: 'The chart is cut off on small screens.', links: [], page_path: '/trackers/1',
    status: 'submitted', admin_note: null, fixed_in: null,
    created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z',
    submitter: 'Alice Example', attachments: [],
    events: [{ id: 1, actor: 'user', from_status: null, to_status: 'submitted', at: '2026-12-01T10:00:00.000Z' }],
    allowed: ['approved', 'not_planned'], ...over,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>(res => { resolve = res; });
  return { promise, resolve };
}

function renderAdmin(url = '/admin?tab=feedback') {
  return render(<MemoryRouter initialEntries={[url]}><Admin /></MemoryRouter>);
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(api.getUsers).mockResolvedValue([]);
  vi.mocked(api.getInvites).mockResolvedValue([]);
  vi.mocked(api.getPausedStores).mockResolvedValue({ paused_hosts: [] });
  vi.mocked(api.feedbackAttachmentUrl).mockImplementation(id => `/api/feedback/attachments/${id}`);
  vi.mocked(api.listAdminFeedback).mockResolvedValue({ counts: COUNTS, total: 2, items: [listItem({ id: 8 }), listItem()] });
  vi.mocked(api.listAgentKeys).mockResolvedValue([]);
  vi.mocked(api.countResetRequests).mockResolvedValue({ pending: 0 });
});

describe('Admin feedback tab', () => {
  it('shows Loading, then the list with counts and a badge for the submitted ones', async () => {
    let resolve!: (v: api.AdminFeedbackList) => void;
    vi.mocked(api.listAdminFeedback).mockReturnValue(new Promise(r => { resolve = r; }));
    renderAdmin();
    await waitFor(() => expect(screen.getAllByText('Loading...').length).toBeGreaterThan(0));

    resolve({ counts: COUNTS, total: 2, items: [listItem({ id: 8 }), listItem()] });
    await waitFor(() => expect(screen.getAllByTestId('inbox-item')).toHaveLength(2));
    expect(screen.getByRole('button', { name: 'Submitted (2)' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'All (2)' })).toBeInTheDocument();
    expect(screen.getByLabelText('2 awaiting review')).toHaveTextContent('2');
    expect(screen.getAllByText('Alice Example')).toHaveLength(2);
  });

  it('shows an empty state', async () => {
    vi.mocked(api.listAdminFeedback).mockResolvedValue({ counts: { ...COUNTS, submitted: 0 }, total: 0, items: [] });
    renderAdmin();
    await screen.findByText('No feedback yet.');
    expect(screen.queryByLabelText(/awaiting review/)).not.toBeInTheDocument();
  });

  it('says so when loading fails, without showing the raw error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listAdminFeedback).mockRejectedValue(new Error('db exploded'));
    renderAdmin();
    await screen.findByText(/Something went wrong loading feedback/);
    expect(screen.queryByText(/db exploded/)).not.toBeInTheDocument();
  });

  it('filters by status through the API', async () => {
    renderAdmin();
    await screen.findAllByTestId('inbox-item');
    fireEvent.click(screen.getByRole('button', { name: 'Approved (0)' }));
    await waitFor(() => expect(api.listAdminFeedback).toHaveBeenCalledWith({ status: 'approved' }));
  });

  it('opens the item named in the URL and shows hostile text as text, links only for http(s)', async () => {
    const hostile = '<script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1) see https://shop.example/a.';
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail({
      message: hostile,
      links: ['https://good.example/page', 'javascript:alert(1)', 'data:text/html,<b>x</b>'],
      admin_note: '<b>note</b>',
      attachments: [{ file_id: 'abc123', width: 64, height: 48 }],
    }));
    const { container } = renderAdmin('/admin?tab=feedback&id=7');
    const box = await screen.findByTestId('inbox-detail');

    expect(api.getAdminFeedback).toHaveBeenCalledWith(7);
    expect(box.textContent).toContain('<script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1)');
    expect(box.textContent).toContain('<b>note</b>');
    expect(container.querySelector('script')).toBeNull();
    expect(box.querySelector('b')).toBeNull();
    expect(box.querySelectorAll('img')).toHaveLength(1); // only the screenshot, not the one in the text
    expect(box.querySelector('img')).toHaveAttribute('src', '/api/feedback/attachments/abc123');

    const hrefs = within(box).getAllByRole('link').map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(expect.arrayContaining(['https://shop.example/a', 'https://good.example/page']));
    expect(hrefs.every(h => h === '/api/feedback/attachments/abc123' || /^https:\/\//.test(h ?? ''))).toBe(true);
    expect(box.textContent).toContain('javascript:alert(1)');
    expect(box.textContent).toContain('data:text/html,<b>x</b>');
  });

  it('shows only the allowed moves, with the right labels', async () => {
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail({ status: 'in_progress', allowed: ['approved', 'not_planned'] }));
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    expect(screen.getByRole('button', { name: 'Back to Approved' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not planned' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /fixed/i })).not.toBeInTheDocument();
  });

  it('marks approved work fixed by hand, and shows the version it was fixed in', async () => {
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail({ status: 'approved', allowed: ['in_progress', 'fixed', 'not_planned'] }));
    vi.mocked(api.setAdminFeedbackStatus).mockResolvedValue(detail({ status: 'fixed', fixed_in: 'v26.12.15.2', allowed: [] }));
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(true);
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Mark fixed' }));
    expect(ask).toHaveBeenCalledWith(expect.stringContaining("Mark #7 fixed? This can't be undone"));
    await waitFor(() => expect(api.setAdminFeedbackStatus).toHaveBeenCalledWith(7, 'fixed', undefined));
    const box = await screen.findByTestId('inbox-detail');
    await waitFor(() => expect(box).toHaveTextContent('in v26.12.15.2'));
    expect(within(box).getByText('Fixed')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark fixed' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/Note for the sender/)).not.toBeInTheDocument();
  });

  it('does nothing when "Mark fixed" is not confirmed', async () => {
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail({ status: 'approved', allowed: ['in_progress', 'fixed', 'not_planned'] }));
    const ask = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Mark fixed' }));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(api.setAdminFeedbackStatus).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Mark fixed' })).toBeEnabled();
  });

  it('other moves are not asked about', async () => {
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail());
    vi.mocked(api.setAdminFeedbackStatus).mockResolvedValue(detail({ status: 'approved', allowed: ['in_progress', 'fixed', 'not_planned'] }));
    const ask = vi.spyOn(window, 'confirm');
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.setAdminFeedbackStatus).toHaveBeenCalledWith(7, 'approved', undefined));
    expect(ask).not.toHaveBeenCalled();
  });

  it('approving sends the note, updates the item, the list and the badge', async () => {
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail());
    vi.mocked(api.setAdminFeedbackStatus).mockResolvedValue(detail({
      status: 'approved', admin_note: 'Planned.', allowed: ['in_progress', 'not_planned'],
    }));
    vi.mocked(api.listAdminFeedback)
      .mockResolvedValueOnce({ counts: COUNTS, total: 2, items: [listItem({ id: 8 }), listItem()] }) // the badge
      .mockResolvedValueOnce({ counts: COUNTS, total: 2, items: [listItem({ id: 8 }), listItem()] }) // the tab
      .mockResolvedValue({
        counts: { ...COUNTS, submitted: 1, approved: 1 }, total: 2,
        items: [listItem({ id: 8 }), listItem({ status: 'approved' })],
      });

    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    expect(screen.getByLabelText('2 awaiting review')).toBeInTheDocument();
    expect(api.listAdminFeedback).toHaveBeenCalledTimes(2); // the badge and the tab, no reload yet

    fireEvent.change(screen.getByLabelText(/Note for the sender/), { target: { value: 'Planned.' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));

    await waitFor(() => expect(api.setAdminFeedbackStatus).toHaveBeenCalledWith(7, 'approved', 'Planned.'));
    await waitFor(() => expect(screen.getByRole('button', { name: 'In progress' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    // These only change when the list is fetched again after the move.
    await waitFor(() => expect(screen.getByLabelText('1 awaiting review')).toBeInTheDocument());
    expect(api.listAdminFeedback).toHaveBeenCalledTimes(3);

    fireEvent.click(screen.getByRole('button', { name: /All feedback/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approved (1)' })).toBeInTheDocument());
    const rows = screen.getAllByTestId('inbox-item');
    expect(within(rows[1]).getByText('Approved')).toBeInTheDocument();
  });

  it('reloads the item and says so when a move is refused', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.getAdminFeedback)
      .mockResolvedValueOnce(detail())
      .mockResolvedValueOnce(detail({ status: 'not_planned', allowed: ['approved'] }));
    vi.mocked(api.setAdminFeedbackStatus).mockRejectedValue(new Error('Feedback cannot move from not_planned to in_progress'));
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await screen.findByRole('alert');
    expect(screen.getByRole('alert')).toHaveTextContent(/could not be made/);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Not planned' })).not.toBeInTheDocument();
  });

  it('says when the item is gone', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.getAdminFeedback).mockRejectedValue(Object.assign(new Error("That isn't here any more."), { status: 404 }));
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByText('That feedback no longer exists.');
  });

  it('says so when the item fails to load, without showing the raw error', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.getAdminFeedback).mockRejectedValue(new Error('db exploded'));
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByText('Something went wrong loading this feedback.');
    expect(screen.queryByText(/db exploded/)).not.toBeInTheDocument();
    expect(log).toHaveBeenCalled();
  });

  it('says so, and logs, when a refused move cannot even be reloaded', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.getAdminFeedback)
      .mockResolvedValueOnce(detail())
      .mockRejectedValueOnce(new Error('network down'));
    vi.mocked(api.setAdminFeedbackStatus).mockRejectedValue(new Error('refused'));
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/could not be reloaded/));
    expect(log).toHaveBeenCalledWith('Failed to reload feedback item after a refused change', expect.any(Error));
  });

  it('ignores a slow answer for an earlier filter', async () => {
    const slow = deferred<api.AdminFeedbackList>();
    const approvedList: api.AdminFeedbackList = {
      counts: COUNTS, total: 1, items: [listItem({ id: 21, status: 'approved', preview: 'Approved item preview' })],
    };
    const submittedList: api.AdminFeedbackList = {
      counts: COUNTS, total: 1, items: [listItem({ id: 22, preview: 'Submitted item preview' })],
    };
    vi.mocked(api.listAdminFeedback)
      .mockResolvedValueOnce({ counts: COUNTS, total: 2, items: [listItem({ id: 8 }), listItem()] }) // the badge
      .mockResolvedValueOnce({ counts: COUNTS, total: 2, items: [listItem({ id: 8 }), listItem()] }) // all
      .mockReturnValueOnce(slow.promise) // Approved: slow
      .mockResolvedValueOnce(submittedList); // Submitted: fast

    renderAdmin();
    await screen.findAllByTestId('inbox-item');
    fireEvent.click(screen.getByRole('button', { name: 'Approved (0)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Submitted (2)' }));
    await screen.findByText('Submitted item preview');

    slow.resolve(approvedList);
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByText('Submitted item preview')).toBeInTheDocument();
    expect(screen.queryByText('Approved item preview')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Submitted (2)' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('keeps the chips usable and marks the list busy while a new filter loads, without the old items', async () => {
    const slow = deferred<api.AdminFeedbackList>();
    vi.mocked(api.listAdminFeedback).mockImplementation(async p =>
      p?.status === 'approved'
        ? slow.promise
        : { counts: COUNTS, total: 2, items: [listItem({ id: 8, preview: 'All filter preview' }), listItem()] });
    renderAdmin();
    await screen.findAllByTestId('inbox-item');

    fireEvent.click(screen.getByRole('button', { name: 'Approved (0)' }));
    await waitFor(() => expect(document.querySelector('[aria-busy="true"]')).not.toBeNull());
    expect(document.querySelector('[aria-busy="true"]')).toHaveTextContent('Loading...');
    expect(screen.queryByTestId('inbox-item')).not.toBeInTheDocument();
    expect(screen.queryByText('All filter preview')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Approved (0)' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Approved (0)' })).toHaveAttribute('aria-pressed', 'true');

    slow.resolve({ counts: COUNTS, total: 1, items: [listItem({ id: 21, status: 'approved', preview: 'Approved item preview' })] });
    await screen.findByText('Approved item preview');
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it('shows a refused move error even when the reloaded item has no moves left', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.getAdminFeedback)
      .mockResolvedValueOnce(detail())
      .mockResolvedValueOnce(detail({ status: 'fixed', fixed_in: 'v1.2', allowed: [] }));
    vi.mocked(api.setAdminFeedbackStatus).mockRejectedValue(new Error('Feedback cannot move from fixed to approved'));
    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument());
    expect(screen.getByRole('alert')).toHaveTextContent(/could not be made/);
    expect(screen.getByText('Fixed')).toBeInTheDocument();
  });

  it('the newest count wins: a slow badge request does not overwrite the inbox counts', async () => {
    const badge = deferred<api.AdminFeedbackList>();
    vi.mocked(api.listAdminFeedback).mockImplementation(async p =>
      p?.limit === 1
        ? badge.promise
        : { counts: { ...COUNTS, submitted: 5 }, total: 5, items: [listItem()] });
    renderAdmin();
    await waitFor(() => expect(screen.getByLabelText('5 awaiting review')).toBeInTheDocument());

    badge.resolve({ counts: { ...COUNTS, submitted: 2 }, total: 2, items: [] }); // older than what the inbox reported
    await new Promise(r => setTimeout(r, 20));
    expect(screen.getByLabelText('5 awaiting review')).toBeInTheDocument();
    expect(screen.queryByLabelText('2 awaiting review')).not.toBeInTheDocument();
  });

  it('a move whose reload outlives a tab switch still updates the badge, quietly', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const reload = deferred<api.AdminFeedbackList>();
    vi.mocked(api.getAdminFeedback).mockResolvedValue(detail());
    vi.mocked(api.setAdminFeedbackStatus).mockResolvedValue(detail({ status: 'approved', allowed: ['in_progress'] }));
    vi.mocked(api.listAdminFeedback)
      .mockResolvedValueOnce({ counts: COUNTS, total: 2, items: [listItem()] }) // the inbox
      .mockResolvedValueOnce({ counts: COUNTS, total: 2, items: [] }) // the badge
      .mockReturnValueOnce(reload.promise); // the reload after the move, held

    renderAdmin('/admin?tab=feedback&id=7');
    await screen.findByTestId('inbox-detail');
    await waitFor(() => expect(screen.getByLabelText('2 awaiting review')).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(api.listAdminFeedback).toHaveBeenCalledTimes(3));
    fireEvent.click(screen.getByRole('button', { name: /Users/ })); // the inbox unmounts
    expect(screen.queryByTestId('inbox-detail')).not.toBeInTheDocument();

    reload.resolve({ counts: { ...COUNTS, submitted: 1, approved: 1 }, total: 2, items: [] });
    await waitFor(() => expect(screen.getByLabelText('1 awaiting review')).toBeInTheDocument());
    await new Promise(r => setTimeout(r, 20));
    expect(err).not.toHaveBeenCalled();
  });

  it('a list that loads after the inbox is gone reports its counts but touches no state', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const slow = deferred<api.AdminFeedbackList>();
    vi.mocked(api.listAdminFeedback).mockReturnValue(slow.promise);
    const onCounts = vi.fn();
    const { unmount } = render(<FeedbackInbox selectedId={null} onSelect={() => {}} onCounts={onCounts} />);
    unmount();
    slow.resolve({ counts: COUNTS, total: 0, items: [] });
    await waitFor(() => expect(onCounts).toHaveBeenCalledWith(COUNTS));
    expect(err).not.toHaveBeenCalled();
  });

  it('other tabs still work and the badge shows on them', async () => {
    renderAdmin('/admin');
    await waitFor(() => expect(screen.getByLabelText('2 awaiting review')).toBeInTheDocument());
    expect(screen.queryByTestId('inbox-item')).not.toBeInTheDocument();
    expect(screen.getByText('Name')).toBeInTheDocument();
  });
});
