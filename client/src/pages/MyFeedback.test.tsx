import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import MyFeedback from './MyFeedback';
import * as api from '../api';

vi.mock('../api');

// Made-up feedback only: this repo is public.
function item(over: Partial<api.FeedbackItem> = {}): api.FeedbackItem {
  return {
    id: 7, message: 'The chart is cut off on small screens.', links: [], page_path: '/trackers/1',
    status: 'submitted', admin_note: null, fixed_in: null,
    created_at: '2026-12-01T10:00:00.000Z', updated_at: '2026-12-01T10:00:00.000Z', attachments: [],
    ...over,
  };
}

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(api.feedbackAttachmentUrl).mockImplementation(id => `/api/feedback/attachments/${id}`);
});

describe('My feedback page', () => {
  it('shows Loading, then the items', async () => {
    let resolve!: (v: api.FeedbackItem[]) => void;
    vi.mocked(api.listMyFeedback).mockReturnValue(new Promise(r => { resolve = r; }));
    render(<MemoryRouter><MyFeedback /></MemoryRouter>);
    expect(screen.getByText('Loading...')).toBeInTheDocument();

    resolve([
      item({ id: 9, status: 'fixed', fixed_in: 'v26.12.15', admin_note: 'Thanks, sorted.' }),
      item({ id: 7 }),
    ]);
    await waitFor(() => expect(screen.getAllByTestId('feedback-item')).toHaveLength(2));
    expect(screen.getByText('#9')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('Fixed in v26.12.15')).toBeInTheDocument();
    expect(screen.getByText('Thanks, sorted.')).toBeInTheDocument();
    expect(screen.getByText('Received')).toBeInTheDocument();
    expect(screen.queryByText('Loading...')).not.toBeInTheDocument();
  });

  it('shows an empty state', async () => {
    vi.mocked(api.listMyFeedback).mockResolvedValue([]);
    render(<MemoryRouter><MyFeedback /></MemoryRouter>);
    await waitFor(() => screen.getByText(/Nothing sent yet/));
  });

  it('says so when loading fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.listMyFeedback).mockRejectedValueOnce(new Error('The server had a problem.')).mockResolvedValueOnce([]);
    render(<MemoryRouter><MyFeedback /></MemoryRouter>);
    await screen.findByText("Couldn't load your feedback.");
    expect(screen.queryByText(/Nothing sent yet/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText(/Nothing sent yet/);
  });

  it('renders hostile text as text: no script, and only http(s) links become links', async () => {
    vi.mocked(api.listMyFeedback).mockResolvedValue([
      item({
        message: '<script>window.__pwned = 1</script> see javascript:alert(1) and https://example.test/page',
        links: ['javascript:alert(2)', 'https://example.test/ok'],
      }),
    ]);
    const { container } = render(<MemoryRouter><MyFeedback /></MemoryRouter>);
    await waitFor(() => screen.getByTestId('feedback-item'));
    expect(container.querySelector('script')).toBeNull();
    expect(screen.getByText(/<script>window.__pwned = 1<\/script>/)).toBeInTheDocument();
    const hrefs = Array.from(container.querySelectorAll('a')).map(a => a.getAttribute('href'));
    expect(hrefs).toEqual(['https://example.test/page', 'https://example.test/ok']);
    expect(screen.getByText('javascript:alert(2)').tagName).toBe('SPAN');
  });

  it('shows screenshots through the checked attachment route', async () => {
    vi.mocked(api.listMyFeedback).mockResolvedValue([
      item({ attachments: [{ file_id: 'a'.repeat(32), width: 800, height: 600 }] }),
    ]);
    render(<MemoryRouter><MyFeedback /></MemoryRouter>);
    const img = await screen.findByAltText('Screenshot for feedback #7');
    expect(img.getAttribute('src')).toBe(`/api/feedback/attachments/${'a'.repeat(32)}`);
  });
});
