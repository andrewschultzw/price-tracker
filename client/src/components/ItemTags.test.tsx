import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ItemTags } from './ItemTags';
import * as api from '../api';

beforeEach(() => vi.restoreAllMocks());

function show(start: string[] = []) {
  function Page() {
    const [tags, setTags] = useState(start);
    return <ItemTags trackerId={7} tags={tags} onChanged={setTags} />;
  }
  render(<Page />);
}
const typeTag = (tag: string) => {
  fireEvent.change(screen.getByLabelText('New tag'), { target: { value: tag } });
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
};

describe("an item's tags", () => {
  it('are added one after the other, as the server keeps them', async () => {
    const add = vi.spyOn(api, 'addTag').mockResolvedValueOnce({ tags: ['Garden'] }).mockResolvedValueOnce({ tags: ['Garden', 'Gifts'] });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    expect(screen.getByLabelText('New tag')).toHaveFocus();
    expect(screen.getByLabelText('New tag')).toHaveAttribute('maxlength', '30');
    typeTag('   ');
    expect(add).not.toHaveBeenCalled();
    typeTag(' garden ');
    expect(await screen.findByText('Garden')).toBeInTheDocument();
    expect(add).toHaveBeenCalledWith(7, 'garden');
    expect(screen.getByLabelText('New tag')).toHaveValue('');
    typeTag('Gifts');
    expect(await screen.findByText('Gifts')).toBeInTheDocument();
  });

  it('one can be taken off, and the page says so', async () => {
    const off = vi.spyOn(api, 'removeTag').mockResolvedValue({ tags: ['Gifts'] });
    show(['Garden', 'Gifts']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag Garden' }));
    await waitFor(() => expect(screen.queryByText('Garden')).toBeNull());
    expect(off).toHaveBeenCalledWith(7, 'Garden');
    expect(screen.getByRole('status')).toHaveTextContent('Removed Garden.');
    expect(screen.getByRole('group', { name: 'Tags' })).toHaveFocus();
  });

  it('a change that failed changes nothing and says why; what was typed stays', async () => {
    vi.spyOn(api, 'addTag').mockRejectedValue(new Error('Made-up outage.'));
    vi.spyOn(api, 'removeTag').mockRejectedValue(new Error('Made-up outage.'));
    show(['Garden']);
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    typeTag('Gifts');
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't add the tag. Made-up outage.");
    expect(screen.getByLabelText('New tag')).toHaveValue('Gifts');
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag Garden' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent("Couldn't remove the tag. Made-up outage."));
    expect(screen.getByText('Garden')).toBeInTheDocument();
  });

  it('one change at a time', async () => {
    const off = vi.spyOn(api, 'removeTag').mockReturnValue(new Promise(() => {}));
    show(['Garden', 'Gifts']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag Garden' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag Gifts' }));
    expect(off).toHaveBeenCalledTimes(1);
  });

  it('ten is the most', () => {
    show(Array.from({ length: 10 }, (_, i) => `Tag ${i}`));
    expect(screen.queryByRole('button', { name: 'Add tag' })).toBeNull();
    expect(screen.getByText("That's the most tags an item can have.")).toBeInTheDocument();
  });

  it('adding the tenth keeps the place on the page, though the field goes', async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `Tag ${i}`);
    vi.spyOn(api, 'addTag').mockResolvedValue({ tags: [...nine, 'Last'] });
    show(nine);
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    typeTag('Last');
    await waitFor(() => expect(screen.queryByLabelText('New tag')).toBeNull());
    expect(screen.getByRole('group', { name: 'Tags' })).toHaveFocus();
    // Taking one off again offers the button, not the field with the phone's keyboard.
    vi.spyOn(api, 'removeTag').mockResolvedValue({ tags: nine });
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag Last' }));
    expect(await screen.findByRole('button', { name: 'Add tag' })).toBeInTheDocument();
    expect(screen.queryByLabelText('New tag')).toBeNull();
  });

  it('Escape closes the field', () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    fireEvent.keyDown(screen.getByLabelText('New tag'), { key: 'Escape' });
    expect(screen.queryByLabelText('New tag')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add tag' })).toHaveFocus();
  });

  it('Escape leaves the field alone while a tag is on its way, or a word is being composed', () => {
    vi.spyOn(api, 'addTag').mockReturnValue(new Promise(() => {}));
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    fireEvent.keyDown(screen.getByLabelText('New tag'), { key: 'Escape', isComposing: true });
    expect(screen.getByLabelText('New tag')).toBeInTheDocument();
    typeTag('Gifts');
    fireEvent.keyDown(screen.getByLabelText('New tag'), { key: 'Escape' });
    expect(screen.getByLabelText('New tag')).toHaveValue('Gifts');
  });

  it("doesn't say removed when the tag is still there", async () => {
    vi.spyOn(api, 'removeTag').mockResolvedValue({ tags: ['Garden'] });
    show(['Garden']);
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag Garden' }));
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't remove the tag. Reload the page and try again.");
    expect(screen.getByRole('status')).toHaveTextContent('');
  });

  it('with nine, adding one that is there already keeps the field', async () => {
    const nine = Array.from({ length: 9 }, (_, i) => `Tag ${i}`);
    vi.spyOn(api, 'addTag').mockResolvedValue({ tags: nine });
    show(nine);
    fireEvent.click(screen.getByRole('button', { name: 'Add tag' }));
    typeTag('tag 3');
    await waitFor(() => expect(screen.getByLabelText('New tag')).toHaveValue(''));
    expect(screen.getByLabelText('New tag')).toHaveFocus();
  });

  it('someone who has moved on meanwhile stays where they are', async () => {
    let answer: (r: { tags: string[] }) => void = () => {};
    vi.spyOn(api, 'removeTag').mockReturnValue(new Promise(r => { answer = r; }));
    show(['Garden', 'Gifts']);
    const garden = screen.getByRole('button', { name: 'Remove tag Garden' });
    garden.focus();
    fireEvent.click(garden);
    const elsewhere = screen.getByRole('button', { name: 'Remove tag Gifts' });
    elsewhere.focus();
    answer({ tags: ['Gifts'] });
    await waitFor(() => expect(screen.queryByText('Garden')).toBeNull());
    expect(elsewhere).toHaveFocus();
  });
});
