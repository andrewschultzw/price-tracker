import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import FeedbackModal from './FeedbackModal';
import * as api from '../api';
import * as shot from '../lib/screenshot';

vi.mock('../api');
vi.mock('../lib/screenshot', async importOriginal => ({
  ...(await importOriginal<typeof import('../lib/screenshot')>()),
  prepareScreenshot: vi.fn(),
}));

function renderAt(path = '/tracker/3', onClose = vi.fn()) {
  render(<MemoryRouter initialEntries={[path]}><FeedbackModal onClose={onClose} /></MemoryRouter>);
  return onClose;
}

const message = () => screen.getByLabelText(/what's working/i);

beforeEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.mocked(shot.prepareScreenshot).mockResolvedValue('UklGRg==');
});

describe('FeedbackModal', () => {
  it('sends the message, links and page, then confirms with the number', async () => {
    vi.mocked(api.submitFeedback).mockResolvedValue({ id: 42, status: 'submitted' });
    renderAt('/tracker/3');
    fireEvent.change(message(), { target: { value: '  The sort is off.  ' } });
    fireEvent.change(screen.getByLabelText('Link 1'), { target: { value: 'https://example.test/a' } });
    fireEvent.click(screen.getByText('Send'));

    await waitFor(() => screen.getByText('Thanks — feedback #42 sent.'));
    expect(api.submitFeedback).toHaveBeenCalledWith({
      message: 'The sort is off.', links: ['https://example.test/a'], page_path: '/tracker/3', screenshots: [],
    });
    expect(screen.getByRole('link', { name: 'My feedback' })).toHaveAttribute('href', '/feedback');
  });

  it('leaves the page out when unticked', async () => {
    vi.mocked(api.submitFeedback).mockResolvedValue({ id: 1, status: 'submitted' });
    renderAt('/settings');
    fireEvent.change(message(), { target: { value: 'hi' } });
    fireEvent.click(screen.getByLabelText(/Include this page/));
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(api.submitFeedback).toHaveBeenCalled());
    expect(vi.mocked(api.submitFeedback).mock.calls[0][0].page_path).toBeNull();
  });

  it('refuses a javascript: link without sending', async () => {
    renderAt();
    fireEvent.change(message(), { target: { value: 'hi' } });
    fireEvent.change(screen.getByLabelText('Link 1'), { target: { value: 'javascript:alert(1)' } });
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/http:\/\/ or https:\/\//);
    expect(api.submitFeedback).not.toHaveBeenCalled();
  });

  it('refuses an empty message and counts characters', async () => {
    renderAt();
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Please write a message.');
    fireEvent.change(message(), { target: { value: 'x'.repeat(4001) } });
    expect(screen.getByText('4001 / 4000')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByRole('alert')).toHaveTextContent('at most 4000');
    expect(api.submitFeedback).not.toHaveBeenCalled();
  });

  it('allows at most 5 links', () => {
    renderAt();
    for (let i = 0; i < 4; i++) fireEvent.click(screen.getByText('Add another link'));
    expect(screen.getByLabelText('Link 5')).toBeInTheDocument();
    expect(screen.queryByText('Add another link')).not.toBeInTheDocument();
  });

  it('adds up to 3 accepted screenshots and sends them', async () => {
    vi.mocked(api.submitFeedback).mockResolvedValue({ id: 5, status: 'submitted' });
    renderAt();
    const input = screen.getByTestId('feedback-file-input');
    const png = (n: string) => new File(['x'], n, { type: 'image/png' });
    fireEvent.change(input, { target: { files: [png('a.png'), png('b.png'), png('c.png'), png('d.png')] } });
    await waitFor(() => screen.getByText('c.png'));
    expect(screen.queryByText('d.png')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('up to 3');
    expect(screen.queryByText('Add screenshot')).not.toBeInTheDocument();

    fireEvent.change(message(), { target: { value: 'see shots' } });
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(api.submitFeedback).toHaveBeenCalled());
    expect(vi.mocked(api.submitFeedback).mock.calls[0][0].screenshots).toEqual(['UklGRg==', 'UklGRg==', 'UklGRg==']);
  });

  it('refuses files that are not PNG, JPEG or WebP', async () => {
    renderAt();
    fireEvent.change(screen.getByTestId('feedback-file-input'), {
      target: { files: [new File(['<svg/>'], 'x.svg', { type: 'image/svg+xml' })] },
    });
    expect(await screen.findByRole('alert')).toHaveTextContent('PNG, JPEG or WebP');
    expect(shot.prepareScreenshot).not.toHaveBeenCalled();
  });

  it("shows the server's message when sending fails", async () => {
    vi.mocked(api.submitFeedback).mockRejectedValue(new Error('You have sent a lot of feedback recently. Please try again later.'));
    renderAt();
    fireEvent.change(message(), { target: { value: 'hi' } });
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByRole('alert')).toHaveTextContent('sent a lot of feedback');
  });

  it('shows a plain message, not internals, when the network or a proxy fails', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.submitFeedback).mockRejectedValueOnce(new TypeError('Failed to fetch'));
    renderAt();
    fireEvent.change(message(), { target: { value: 'hi' } });
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong sending your feedback');

    vi.mocked(api.submitFeedback).mockRejectedValueOnce(new SyntaxError('Unexpected token <'));
    fireEvent.click(screen.getByText('Send'));
    await waitFor(() => expect(api.submitFeedback).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alert')).toHaveTextContent('Something went wrong sending your feedback');
    expect(screen.getByRole('alert')).not.toHaveTextContent('413');
  });

  function paste(types: string[], files: File[]) {
    const items = files.map(f => ({ kind: 'file', type: f.type, getAsFile: () => f }));
    const evt = { clipboardData: { types, items } };
    fireEvent.paste(message(), evt);
  }

  it('adds a pasted image when the clipboard holds only an image', async () => {
    renderAt();
    paste(['Files'], [new File(['x'], 'clip.png', { type: 'image/png' })]);
    await screen.findByText('Pasted image');
    expect(shot.prepareScreenshot).toHaveBeenCalledTimes(1);
  });

  it('pastes text only when the clipboard holds text and a picture of it (spreadsheet copy)', async () => {
    renderAt();
    paste(['text/plain', 'Files'], [new File(['x'], 'cells.png', { type: 'image/png' })]);
    await new Promise(r => setTimeout(r, 20));
    expect(screen.queryByText('Pasted image')).not.toBeInTheDocument();
    expect(shot.prepareScreenshot).not.toHaveBeenCalled();
  });

  it('shows a plain message when the reply is not JSON', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.mocked(api.submitFeedback).mockRejectedValueOnce(new SyntaxError("Unexpected token '<'"));
    renderAt();
    fireEvent.change(message(), { target: { value: 'hi' } });
    fireEvent.click(screen.getByText('Send'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Something went wrong sending your feedback');
  });

  it('closes on Escape', () => {
    const onClose = renderAt();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('stays open while sending', async () => {
    let finish!: (v: { id: number; status: 'submitted' }) => void;
    vi.mocked(api.submitFeedback).mockReturnValue(new Promise(r => { finish = r; }));
    const onClose = renderAt();
    fireEvent.change(message(), { target: { value: 'hi' } });
    fireEvent.click(screen.getByText('Send'));
    await screen.findByText('Sending…');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.getByText('Cancel')).toBeDisabled();
    expect(onClose).not.toHaveBeenCalled();
    finish({ id: 3, status: 'submitted' });
    await screen.findByText('Thanks — feedback #3 sent.');
  });

  it('closes on a backdrop click, but not when a drag from the form ends on the backdrop', () => {
    const onClose = renderAt();
    const backdrop = screen.getByRole('dialog').parentElement!;
    fireEvent.mouseDown(message());
    fireEvent.click(backdrop);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.mouseDown(backdrop);
    fireEvent.click(backdrop);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('fitWithin', () => {
  it('shrinks the long edge to 2560 and never enlarges', () => {
    expect(shot.fitWithin(5120, 1440)).toEqual({ width: 2560, height: 720 });
    expect(shot.fitWithin(1000, 4000)).toEqual({ width: 640, height: 2560 });
    expect(shot.fitWithin(800, 600)).toEqual({ width: 800, height: 600 });
  });
});
