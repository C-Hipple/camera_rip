import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import DirectorySelector, { filterDirectories } from './DirectorySelector';

const directories = [
  { name: '2025-12-11 Holiday Party', photo_count: 200, selected_count: 12 },
  { name: '2025-11-02 Hike', photo_count: 40, selected_count: 0 },
  { name: '2024-11-20 Big Park', photo_count: 99, selected_count: 7 },
];

const setup = () => {
  const onChange = jest.fn();
  render(<DirectorySelector directories={directories} value="2025-12-11 Holiday Party" onChange={onChange} />);
  return { onChange, input: screen.getByRole('combobox') };
};

const optionNames = () => screen.queryAllByRole('option').map(o => o.textContent);

test('filterDirectories matches every word, in any order and case, on the name only', () => {
  const names = (query) => filterDirectories(directories, query).map(d => d.name);
  expect(names('')).toHaveLength(3);
  expect(names('HIKE 2025')).toEqual(['2025-11-02 Hike']);
  expect(names('200')).toEqual([]);
});

test('typing filters the list and clicking a match opens it', () => {
  const { onChange, input } = setup();
  expect(input).toHaveValue('2025-12-11 Holiday Party (12 / 200)');
  expect(optionNames()).toEqual([]);

  userEvent.click(input);
  expect(optionNames()).toHaveLength(3);
  userEvent.type(input, 'park');
  expect(optionNames()).toEqual(['2024-11-20 Big Park (7 / 99)']);

  userEvent.click(screen.getByRole('option'));
  expect(onChange).toHaveBeenCalledWith('2024-11-20 Big Park');
  expect(optionNames()).toEqual([]);
  expect(input).not.toHaveFocus();
});

test('arrows and Enter pick a match', () => {
  const { onChange, input } = setup();
  userEvent.click(input);
  userEvent.type(input, '-11-');
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledWith('2024-11-20 Big Park');
});

test('no match says so, Enter does nothing, and Escape puts the open folder back', () => {
  const { onChange, input } = setup();
  userEvent.click(input);
  userEvent.type(input, 'zzz');
  expect(screen.getByText('No matching folders')).toBeInTheDocument();
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(onChange).not.toHaveBeenCalled();
  expect(input).toHaveValue('2025-12-11 Holiday Party (12 / 200)');
});

test('Escape stays in the dropdown, so an open editor does not close with it', () => {
  const onWindowKey = jest.fn();
  window.addEventListener('keydown', onWindowKey);
  try {
    const { input } = setup();
    userEvent.click(input);
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(optionNames()).toEqual([]);
    expect(onWindowKey).not.toHaveBeenCalled();
  } finally {
    window.removeEventListener('keydown', onWindowKey);
  }
});

test('pressing outside closes the list even where the press would not move focus', () => {
  const { input } = setup();
  // userEvent's click focuses for real, so focus is there to be given up.
  userEvent.click(input);
  // A zoomed photo prevents its mousedown default, so no blur comes from it.
  fireEvent.pointerDown(screen.getAllByRole('option')[0]);
  expect(input).toHaveFocus();
  fireEvent.pointerDown(document.body);
  expect(input).not.toHaveFocus();
  expect(optionNames()).toEqual([]);
});

test('opened folders come first under a heading, and go by their label rather than their id', () => {
  const calendar = { name: '.folder-0123456789ab', label: 'calendar', path: '/home/me/calendar', folder: true, photo_count: 24, selected_count: 3 };
  const gone = { name: '.folder-ba9876543210', label: 'old picks', path: '/home/me/old picks', folder: true, missing: true, photo_count: 0, selected_count: 0 };
  const onChange = jest.fn();
  render(<DirectorySelector directories={[...directories, calendar, gone]} value={calendar.name} onChange={onChange} />);
  const input = screen.getByRole('combobox');
  expect(input).toHaveValue('calendar (3 / 24)');

  userEvent.click(input);
  expect(optionNames().slice(0, 3)).toEqual(['calendar (3 / 24)', 'old picks (not found)', '2025-12-11 Holiday Party (12 / 200)']);
  expect(screen.getByText('Folders')).toBeInTheDocument();
  // The arrows follow the order on screen, headings aside
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'ArrowDown' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(onChange).toHaveBeenCalledWith('2025-12-11 Holiday Party');

  userEvent.click(input);
  userEvent.type(input, '0123');
  expect(optionNames()).toEqual([]);
  userEvent.clear(input);
  userEvent.type(input, 'cal');
  expect(optionNames()).toEqual(['calendar (3 / 24)']);
  expect(screen.queryByText('Imported sessions')).not.toBeInTheDocument();
});
