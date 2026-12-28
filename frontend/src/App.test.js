import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import App from './App';
import { FPS_STEPS } from './GifModal';

const originalFetch = global.fetch;
afterEach(() => {
  localStorage.clear();
  global.fetch = originalFetch;
  // jsdom has no matchMedia; tests that fake a phone viewport define it
  delete window.matchMedia;
});

// jsdom leaves matchMedia undefined, so the app renders desktop by default.
// Defining it with matches: true switches the app to the mobile layout.
const fakeMobileViewport = () => {
  window.matchMedia = (query) => ({
    matches: true,
    media: query,
    addEventListener: () => { },
    removeEventListener: () => { },
  });
};

// A streamed (NDJSON) response that hands over one event per read, the way
// the backend reports an import's or a focus check's progress.
const ndjsonResponse = (events) => {
  const lines = events.map(evt => new TextEncoder().encode(`${JSON.stringify(evt)}\n`));
  return Promise.resolve({
    ok: true,
    body: {
      getReader: () => ({
        read: () => Promise.resolve(lines.length > 0 ? { done: false, value: lines.shift() } : { done: true }),
      }),
    },
  });
};

const mockApi = ({ photos = [], saved = [], gallery = null, albums = [], upload = null, edits = {}, editResult = null, directories = null, sdSpace = null, blurry = [], scenes = [], videoInfo = {} } = {}) => {
  const jsonResponse = (data, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(data) });
  const sessions = directories || [{ name: 'session-1', photo_count: photos.length, selected_count: saved.length }];
  global.fetch = jest.fn((url, options) => {
    const path = String(url);
    if (path.includes('/api/detect-blur')) {
      const total = JSON.parse(options.body).files.length;
      return ndjsonResponse([
        { type: 'start', total },
        { type: 'progress', checked: total, total },
        { type: 'done', checked: total, blurry, failed: [], scores: {}, threshold: 5.5 },
      ]);
    }
    if (path.includes('/api/make-gif')) {
      const { files } = JSON.parse(options.body);
      return ndjsonResponse([
        { type: 'start', total: files.length },
        { type: 'progress', done: files.length, total: files.length },
        { type: 'encoding' },
        { type: 'done', file: `${files[0].replace(/\.JPG$/, '')}_${files.length}f.gif`, path: '/photos/session-1/gifs/x.gif', bytes: 2400000, width: 640, height: 427, frames: files.length },
      ]);
    }
    if (path.includes('/api/scenes')) return jsonResponse({ scenes, max_gap_seconds: 2 });
    if (path.includes('/api/directories')) return jsonResponse(sessions);
    if (path.includes('/api/photos?')) return jsonResponse(photos);
    if (path.includes('/api/selected-photos')) return jsonResponse(saved);
    if (path.includes('/api/export-status')) return jsonResponse({ selected_count: saved.length, raw_count: 0, missing_count: 0 });
    if (path.includes('/api/sd-space')) return jsonResponse(sdSpace || { usb_connected: false });
    if (path.includes('/api/gallery-config')) return jsonResponse(gallery || { configured: false, base_url: '' });
    if (path.includes('/api/gallery-albums')) return jsonResponse({ albums });
    if (path.includes('/api/gallery-upload')) return jsonResponse(upload || { status: 'uploaded', url: '' });
    if (path.includes('/api/video-info')) return jsonResponse(videoInfo);
    if (path.includes('/api/edit-photo')) return jsonResponse(editResult || { status: 'edited', edit: { exposure: 0, black: 0 } });
    if (path.includes('/api/revert-photo')) return jsonResponse({ status: 'reverted' });
    if (path.includes('/api/edits')) return jsonResponse(edits);
    return jsonResponse({});
  });
};

// Every test starts from an empty library rather than the network: a backend
// left running on :5001 would otherwise answer, and its directory listing
// prunes the stashed review state the next test sets up. Tests that need
// photos call mockApi again with them.
beforeEach(() => mockApi());

// The body of the nth POST the app made to the given endpoint.
const postedTo = (endpoint) => {
  const call = global.fetch.mock.calls.find(([url]) => String(url).includes(endpoint));
  return call ? JSON.parse(call[1].body) : null;
};

test('renders photo selector app', () => {
  render(<App />);
  const heading = screen.getByText(/Photo Selector/i);
  expect(heading).toBeInTheDocument();
});

test('renders import button', () => {
  render(<App />);
  const importButton = screen.getByRole('button', { name: /^Import$/i });
  expect(importButton).toBeInTheDocument();
  expect(importButton).not.toBeDisabled();
});

test('renders navigation buttons in disabled state when no photos', () => {
  render(<App />);
  const prevButton = screen.getByRole('button', { name: /Previous/i });
  const nextButton = screen.getByRole('button', { name: /Next/i });
  expect(prevButton).toBeDisabled();
  expect(nextButton).toBeDisabled();
});

test('batch actions live on their own row, apart from the review buttons', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG'] });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });

  const reviewRow = container.querySelector('.control-row-photo');
  const sessionRow = container.querySelector('.control-row-session');
  // Next must not end up shoulder to shoulder with Save or Export
  expect(reviewRow).toContainElement(screen.getByRole('button', { name: /^Next$/i }));
  expect(sessionRow).toContainElement(screen.getByRole('button', { name: /^Save 0 Selections$/i }));
  expect(sessionRow).toContainElement(screen.getByRole('button', { name: /^Export RAW$/i }));
  expect(sessionRow).toContainElement(screen.getByRole('button', { name: /^Find Blurry$/i }));
  // navigate / review / photo tools / view
  expect(reviewRow.querySelectorAll('.control-group')).toHaveLength(4);
});

test('restores unsaved selections and deletion marks from localStorage', async () => {
  localStorage.setItem('camera-rip.pending.session-1', JSON.stringify({
    selected: ['100_IMG_0001.JPG', 'gone.JPG', 'already-saved.JPG'],
    deleted: ['100_IMG_0002.JPG'],
  }));
  mockApi({
    photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0003.JPG', 'already-saved.JPG'],
    saved: ['already-saved.JPG'],
  });
  render(<App />);
  // One pending selection survives: gone.JPG no longer exists and
  // already-saved.JPG is on disk already, so both are dropped.
  expect(await screen.findByRole('button', { name: /Save 1 Selection/i })).toBeInTheDocument();
  expect(await screen.findByRole('option', { name: /Marked for Deletion \(1\)/i })).toBeInTheDocument();
});

test('Find Blurry marks what the focus check flags and opens the deletion review, deleting nothing', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0003.JPG', '100_IMG_0004.JPG'],
    saved: ['100_IMG_0003.JPG'],
    // 0001 comes back blurry too, standing in for a photo the user selected
    // while the check was still running.
    blurry: ['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0004.JPG'],
  });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(4\)/i });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 1 Selection/i });

  fireEvent.click(screen.getByRole('button', { name: /^Find Blurry$/i }));

  // Only photos still awaiting a verdict are sent: not the selected one, not the saved one
  await waitFor(() => expect(postedTo('/api/detect-blur')).toEqual({
    directory: 'session-1',
    files: ['100_IMG_0002.JPG', '100_IMG_0004.JPG'],
  }));
  // The carousel switches to the photos marked for deletion...
  const deletedOption = await screen.findByRole('option', { name: 'Marked for Deletion (2)' });
  await waitFor(() => expect(deletedOption.selected).toBe(true));
  // ...where the usual button waits for the user to approve the deletion
  expect(screen.getByRole('button', { name: 'Delete 2 from Disk' })).toBeInTheDocument();
  expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/api/delete-photos'))).toBe(false);
  // A selection always outranks the focus check
  expect(screen.getByRole('button', { name: /Save 1 Selection/i })).toBeInTheDocument();
  // The marks are stashed like hand-made ones, so a closed tab keeps them
  await waitFor(() => expect(JSON.parse(localStorage.getItem('camera-rip.pending.session-1'))).toEqual({
    selected: ['100_IMG_0001.JPG'],
    deleted: ['100_IMG_0002.JPG', '100_IMG_0004.JPG'],
  }));
  // Done checking, so the button is ready for another pass
  expect(screen.getByRole('button', { name: /^Find Blurry$/i })).not.toBeDisabled();
});

test('Find Blurry leaves the view alone when every photo is in focus', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'], blurry: [] });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });

  fireEvent.click(screen.getByRole('button', { name: /^Find Blurry$/i }));

  expect(await screen.findByText(/No blurry photos among the 2 checked/i)).toBeInTheDocument();
  expect(screen.getByRole('option', { name: /All Images \(2\)/i }).selected).toBe(true);
  expect(screen.getByRole('option', { name: 'Marked for Deletion (0)' })).toBeInTheDocument();
});

test('a film strip with fewer photos than slots shows each photo once', async () => {
  // Two photos is what a focus check that finds two missed shots leaves in
  // the deletion review.
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'] });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });
  const thumbs = Array.from(container.querySelectorAll('.carousel-thumbnail img'));
  expect(thumbs.map(img => img.getAttribute('src').match(/100_IMG_000\d\.JPG$/)[0]))
    .toEqual(['100_IMG_0001.JPG', '100_IMG_0002.JPG']);
  expect(container.querySelector('.carousel-thumbnail.active img').getAttribute('src'))
    .toMatch(/100_IMG_0001\.JPG$/);
});

test('a film strip with more photos than slots shows seven around the current one', async () => {
  const photos = Array.from({ length: 10 }, (_, i) => `100_IMG_${String(i + 1).padStart(4, '0')}.JPG`);
  mockApi({ photos });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(10\)/i });
  const names = Array.from(container.querySelectorAll('.carousel-thumbnail img'))
    .map(img => img.getAttribute('src').match(/100_IMG_\d{4}\.JPG$/)[0]);
  expect(names).toEqual([photos[7], photos[8], photos[9], photos[0], photos[1], photos[2], photos[3]]);
});

// Five photos: a burst of three, then a pair.
const burstSession = {
  photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0003.JPG', '100_IMG_0004.JPG', '100_IMG_0005.JPG'],
  scenes: [
    ['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0003.JPG'],
    ['100_IMG_0004.JPG', '100_IMG_0005.JPG'],
  ],
};

// The film strip as text, each thumbnail by its photo number: "(" and ")"
// are where a scene's bar starts and stops, and "-" is a bar reaching across
// to the next thumbnail. A bar that runs off the edge of the strip has no
// bracket on that side.
const filmStrip = (container) => Array.from(container.querySelectorAll('.carousel-item')).map(item => {
  const number = item.querySelector('img').getAttribute('alt').match(/(\d)\.JPG$/)[1];
  const bar = item.querySelector('.carousel-scene-bar').classList;
  if (!bar.contains('in-scene')) return number;
  return `${bar.contains('continues-prev') ? '' : '('}${number}${bar.contains('continues-next') ? '' : ')'}${bar.contains('joins-next') ? '-' : ''}`;
}).join(' ');

const deletionCount = () => screen.getByRole('option', { name: /Marked for Deletion/ }).textContent;

test('the film strip brackets each scene and the photo says where it stands in its own', async () => {
  mockApi(burstSession);
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(5\)/i });
  expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/scenes?directory=session-1'));

  // Five photos fit the strip, so each shows once, in order.
  await waitFor(() => expect(filmStrip(container)).toBe('(1- 2- 3) (4- 5)'));
  expect(await screen.findByText('1 of 3 in this scene')).toBeInTheDocument();
  // Neighbouring scenes alternate colours
  const tones = Array.from(container.querySelectorAll('.carousel-scene-bar')).map(bar => bar.className.match(/scene-tone-(\d)/)[1]);
  expect(tones).toEqual(['0', '0', '0', '1', '1']);

  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 'k' });
  expect(await screen.findByText('1 of 2 in this scene')).toBeInTheDocument();

  // The grid has no room for a bracket that breaks at every row, so each
  // photo carries its place in the scene instead.
  fireEvent.click(screen.getByRole('button', { name: /Thumbnail View/i }));
  const badges = Array.from(container.querySelectorAll('.thumbnail-scene-badge')).map(badge => badge.textContent);
  expect(badges).toEqual(['1/3', '2/3', '3/3', '1/2', '2/2']);
});

test('a scene bar breaks where the strip wraps around and runs off its edges', async () => {
  // Nine photos, more than the strip holds: a burst of three, a pair, two
  // lone shots and a closing pair.
  const photos = Array.from({ length: 9 }, (_, i) => `100_IMG_000${i + 1}.JPG`);
  mockApi({ photos, scenes: [photos.slice(0, 3), photos.slice(3, 5), photos.slice(7, 9)] });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(9\)/i });

  // The strip is centred on photo 1 and wraps around: 7 8 9 | 1 2 3 4. The
  // bars break where it wraps, even though 9 and 1 sit side by side, and the
  // pair 4-5 runs off the right edge because it carries on out of sight.
  await waitFor(() => expect(filmStrip(container)).toBe('7 (8- 9) (1- 2- 3) (4'));
});

test('photos in no scene get no bracket and no scene button', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'], scenes: [] });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 1 Selection/i });

  expect(filmStrip(container)).toBe('1 2');
  expect(screen.queryByText(/in this scene/)).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: /from Scene/ })).not.toBeInTheDocument();
});

test('once a photo is selected, the rest of its scene can be marked for deletion and unmarked again', async () => {
  mockApi(burstSession);
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(5\)/i });
  await screen.findByText('1 of 3 in this scene');

  // Nothing is chosen yet, so there is no keeper to condemn the rest for
  expect(screen.queryByRole('button', { name: /from Scene/ })).not.toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'o' });
  expect(deletionCount()).toBe('Marked for Deletion (0)');

  // Keep two frames of the burst: 2, then 1
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 1 Selection/i });
  fireEvent.keyDown(window, { key: 'j' });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 2 Selections/i });

  // Photo 2 was chosen too, so only photo 3 is left to mark
  fireEvent.click(await screen.findByRole('button', { name: 'Mark 1 Other from Scene for Deletion' }));
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (1)'));
  expect(screen.getByRole('button', { name: /Save 2 Selections/i })).toBeInTheDocument();
  // Stashed like any other mark; the next scene is untouched
  await waitFor(() => expect(JSON.parse(localStorage.getItem('camera-rip.pending.session-1'))).toEqual({
    selected: ['100_IMG_0002.JPG', '100_IMG_0001.JPG'],
    deleted: ['100_IMG_0003.JPG'],
  }));

  // The same key takes the marks back off, and puts them on again
  expect(screen.getByRole('button', { name: 'Unmark 1 Other from Scene' })).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'o' });
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (0)'));
  fireEvent.keyDown(window, { key: 'o' });
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (1)'));
});

test('a saved photo marks the rest of its scene the same way', async () => {
  mockApi({ ...burstSession, saved: ['100_IMG_0002.JPG'] });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(5\)/i });
  fireEvent.keyDown(window, { key: 'k' });

  fireEvent.click(await screen.findByRole('button', { name: 'Mark 2 Others from Scene for Deletion' }));
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (2)'));
  await waitFor(() => expect(JSON.parse(localStorage.getItem('camera-rip.pending.session-1')).deleted)
    .toEqual(['100_IMG_0001.JPG', '100_IMG_0003.JPG']));
});

test('the scene button says so when the rest of the scene is selected too', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'], scenes: [['100_IMG_0001.JPG', '100_IMG_0002.JPG']] });
  render(<App />);
  await screen.findByText('1 of 2 in this scene');
  fireEvent.keyDown(window, { key: 's' });
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 2 Selections/i });

  const button = screen.getByRole('button', { name: 'Mark Others from Scene for Deletion' });
  expect(button).toBeDisabled();
  expect(button).toHaveAttribute('title', expect.stringMatching(/nothing to mark/));
});

test('g picks GIF frames apart from selection, and Make GIF saves them in film strip order at the chosen speed', async () => {
  mockApi(burstSession);
  const { container } = render(<App />);
  await screen.findByText('1 of 3 in this scene');
  const makeGif = () => screen.getByRole('button', { name: /^Make GIF/ });
  expect(makeGif()).toBeDisabled();

  // Picked out of order: photo 4, then photo 2.
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 'k' });
  await screen.findByText('1 of 2 in this scene');
  fireEvent.keyDown(window, { key: 'g' });
  fireEvent.keyDown(window, { key: 'j' });
  fireEvent.keyDown(window, { key: 'j' });
  await screen.findByText('2 of 3 in this scene');
  fireEvent.keyDown(window, { key: 'g' });

  // They play in film strip order, and picking them selects nothing.
  expect(await screen.findByRole('button', { name: /In GIF #1/ })).toBeInTheDocument();
  expect(makeGif()).toHaveTextContent('Make GIF (2)');
  expect(makeGif()).not.toBeDisabled();
  expect(screen.getByRole('button', { name: /^Save 0 Selections$/ })).toBeInTheDocument();
  expect(Array.from(container.querySelectorAll('.thumbnail-gif-badge')).map(b => b.textContent)).toEqual(['GIF 1', 'GIF 2']);
  expect(screen.getByRole('option', { name: 'GIF Frames (2)' })).toBeInTheDocument();

  // Shift+G takes the whole burst, and again puts it all back out.
  fireEvent.keyDown(window, { key: 'G', shiftKey: true });
  await waitFor(() => expect(makeGif()).toHaveTextContent('Make GIF (4)'));
  fireEvent.keyDown(window, { key: 'G', shiftKey: true });
  await waitFor(() => expect(makeGif()).toHaveTextContent('Make GIF (1)'));
  expect(makeGif()).toBeDisabled();
  fireEvent.keyDown(window, { key: 'G', shiftKey: true });
  await waitFor(() => expect(makeGif()).toHaveTextContent('Make GIF (4)'));

  fireEvent.click(makeGif());
  const dialog = await screen.findByRole('dialog', { name: 'Make a GIF' });
  // Review shortcuts are off while it is open.
  fireEvent.keyDown(window, { key: 'g' });
  expect(makeGif()).toHaveTextContent('Make GIF (4)');

  fireEvent.change(screen.getByLabelText(/Speed/), { target: { value: String(FPS_STEPS.indexOf(4)) } });
  expect(dialog).toHaveTextContent('4 fps · 250 ms a frame');
  fireEvent.click(screen.getByLabelText(/Bounce/));
  fireEvent.change(screen.getByLabelText('Size'), { target: { value: '480' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create GIF' }));

  expect(await screen.findByText('Saved 100_IMG_0001_4f.gif')).toBeInTheDocument();
  expect(postedTo('/api/make-gif')).toEqual({
    directory: 'session-1',
    files: ['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0003.JPG', '100_IMG_0004.JPG'],
    delay: 25,
    size: 480,
    bounce: true,
    once: false,
  });
  expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', expect.stringContaining('/photos/session-1/gifs/100_IMG_0001_4f.gif'));

  // A frame can be dropped from the dialog, and Escape closes it.
  fireEvent.click(screen.getByRole('button', { name: 'Remove 100_IMG_0004.JPG from the GIF' }));
  await waitFor(() => expect(makeGif()).toHaveTextContent('Make GIF (3)'));
  fireEvent.keyDown(window, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Make a GIF' })).not.toBeInTheDocument());
});

test('Shift+D marks the whole scene for deletion and unmarks it again', async () => {
  mockApi(burstSession);
  render(<App />);
  await screen.findByText('1 of 3 in this scene');

  fireEvent.keyDown(window, { key: 'D', shiftKey: true });
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (3)'));
  // Only the burst; the pair after it is another scene
  await waitFor(() => expect(JSON.parse(localStorage.getItem('camera-rip.pending.session-1')).deleted)
    .toEqual(['100_IMG_0001.JPG', '100_IMG_0002.JPG', '100_IMG_0003.JPG']));

  fireEvent.click(screen.getByRole('button', { name: /Unmark Scene \(3\)/ }));
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (0)'));
  fireEvent.click(screen.getByRole('button', { name: /Mark Scene \(3\) for Deletion/ }));
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (3)'));
});

test('Shift+D keeps selected photos and acts like d outside a scene', async () => {
  mockApi({ ...burstSession, scenes: [burstSession.scenes[0]] });
  render(<App />);
  await screen.findByText('1 of 3 in this scene');
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 1 Selection/i });

  // From an unchosen photo, the button counts the one being kept
  fireEvent.keyDown(window, { key: 'j' });
  expect(await screen.findByRole('button', { name: /Mark Scene \(2\/3\) for Deletion/ })).toBeInTheDocument();
  fireEvent.keyDown(window, { key: 'k' });

  fireEvent.keyDown(window, { key: 'D', shiftKey: true });
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (2)'));
  expect(screen.getByRole('button', { name: /Save 1 Selection/i })).toBeInTheDocument();

  // Photo 4 shares no scene, so D marks just it
  fireEvent.keyDown(window, { key: 'k' });
  fireEvent.keyDown(window, { key: 'k' });
  // Some keyboards report the letter unshifted with Shift held
  fireEvent.keyDown(window, { key: 'd', shiftKey: true });
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (3)'));
});

test('mobile: the selected panel marks the rest of the scene', async () => {
  fakeMobileViewport();
  mockApi(burstSession);
  const { container } = render(<App />);
  await screen.findByText('1 of 3 in this scene');

  const photoArea = container.querySelector('.main-photo-area');
  const tap = () => {
    fireEvent.touchStart(photoArea, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchEnd(photoArea, { changedTouches: [{ clientX: 100, clientY: 100 }] });
  };
  tap();
  tap();

  fireEvent.click(await screen.findByRole('button', { name: '🗑 Mark 2 others from scene' }));
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (2)'));
  fireEvent.click(screen.getByRole('button', { name: '↺ Unmark 2 from scene' }));
  await waitFor(() => expect(deletionCount()).toBe('Marked for Deletion (0)'));
});

test('sidebar shows how full a connected SD card is', async () => {
  const gb = 1024 ** 3;
  mockApi({
    sdSpace: {
      usb_connected: true,
      name: 'EOS_DIGITAL',
      mount_point: '/Volumes/EOS_DIGITAL',
      total_bytes: 64 * gb,
      free_bytes: 16 * gb,
      used_bytes: 48 * gb,
    },
  });
  render(<App />);
  expect(await screen.findByText('SD card · EOS_DIGITAL')).toBeInTheDocument();
  expect(screen.getByText('75% full')).toBeInTheDocument();
  expect(screen.getByText('16 GB of 64 GB')).toBeInTheDocument();
});

test('the SD card meter stays hidden when no card is connected', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG'] });
  render(<App />);
  // Wait for the sidebar to settle before asserting the meter is absent.
  expect(await screen.findByRole('button', { name: /Delete Already Imported from SD Card/i })).toBeInTheDocument();
  expect(screen.queryByText(/full$/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Free space:/)).not.toBeInTheDocument();
});

test('directory selector labels each session with selected / total counts', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG'],
    directories: [
      { name: '2025-12-11 Holiday Party', photo_count: 200, selected_count: 12 },
      { name: '2025-11-02 Hike', photo_count: 40, selected_count: 0 },
    ],
  });
  render(<App />);
  const selector = await screen.findByRole('combobox', { name: 'Imported folder' });
  expect(selector).toHaveValue('2025-12-11 Holiday Party (12 / 200)');
  fireEvent.focus(selector);
  expect(screen.getByRole('option', { name: '2025-12-11 Holiday Party (12 / 200)' })).toBeInTheDocument();
  expect(screen.getByRole('option', { name: '2025-11-02 Hike (0 / 40)' })).toBeInTheDocument();
  // The first session is the one opened, and its photos were requested by name.
  expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/photos?directory=2025-12-11%20Holiday%20Party'));
});

test('mobile: double-tap selects the photo and the action bar unselects it', async () => {
  fakeMobileViewport();
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'] });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });
  expect(screen.getByText(/Double-tap photo to select/i)).toBeInTheDocument();

  const photoArea = container.querySelector('.main-photo-area');
  const tap = () => {
    fireEvent.touchStart(photoArea, { touches: [{ clientX: 100, clientY: 100 }] });
    fireEvent.touchEnd(photoArea, { changedTouches: [{ clientX: 100, clientY: 100 }] });
  };

  // A single tap must not select
  tap();
  expect(container.querySelector('.mobile-selected-panel')).toBeNull();

  // The second tap completes the double-tap and opens the selected panel
  tap();
  await waitFor(() => expect(container.querySelector('.mobile-selected-panel')).toBeInTheDocument());
  expect(screen.getByRole('button', { name: /Save \(1\)/i })).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: '✕ Unselect' }));
  await waitFor(() => expect(container.querySelector('.mobile-selected-panel')).toBeNull());
  expect(screen.getByText(/Double-tap photo to select/i)).toBeInTheDocument();
});

test('stashes selections to localStorage as they are made', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'] });
  render(<App />);
  // Wait for the photo list to load before using a keyboard shortcut
  await screen.findByRole('option', { name: /All Images \(2\)/i });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 1 Selection/i });
  expect(JSON.parse(localStorage.getItem('camera-rip.pending.session-1'))).toEqual({
    selected: ['100_IMG_0001.JPG'],
    deleted: [],
  });
});

test('gallery upload button is hidden until a photo is selected, and posts title and hashtags', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
    upload: { status: 'uploaded', url: 'https://gallery.example/p/42' },
  });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });

  // Nothing selected yet, so there is nothing to upload
  expect(screen.queryByRole('button', { name: /Upload to Gallery/i })).not.toBeInTheDocument();

  fireEvent.keyDown(window, { key: 's' });
  const uploadButton = await screen.findByRole('button', { name: /Upload to Gallery/i });
  fireEvent.click(uploadButton);

  fireEvent.change(await screen.findByLabelText(/Title/i), { target: { value: 'Sunrise' } });
  fireEvent.change(screen.getByLabelText(/Hashtags/i), { target: { value: '#film #mono' } });
  // This gallery has no albums, so the modal offers no dropdown to pick one in
  expect(screen.queryByLabelText(/Album/i)).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /^Upload$/i }));

  await waitFor(() => expect(postedTo('/api/gallery-upload')).toEqual({
    directory: 'session-1',
    filename: '100_IMG_0001.JPG',
    title: 'Sunrise',
    tags: '#film #mono',
    album: '',
  }));
  // A successful upload closes the modal
  await waitFor(() => expect(screen.queryByLabelText(/Hashtags/i)).not.toBeInTheDocument());
});

test("the upload modal offers the gallery's albums and posts the one picked", async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
    albums: [
      { id: '9f2c1ab4', slug: 'iceland-2024', title: 'Iceland, 2024', count: 18 },
      { id: '0e79868e', slug: 'estuary', title: 'Estuary', count: 0 },
    ],
  });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });

  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));

  const albums = await screen.findByLabelText(/Album/i);
  expect(screen.getByRole('option', { name: 'Iceland, 2024 (18)' })).toBeInTheDocument();
  // An album nobody has filed anything into yet is offered without a count
  expect(screen.getByRole('option', { name: 'Estuary' })).toBeInTheDocument();
  // Filing a photo into no album at all stays the default
  expect(albums.value).toBe('');

  fireEvent.change(albums, { target: { value: '9f2c1ab4' } });
  fireEvent.click(screen.getByRole('button', { name: /^Upload$/i }));

  // The album travels as its id, which is what the gallery files it under
  await waitFor(() => expect(postedTo('/api/gallery-upload')).toEqual({
    directory: 'session-1',
    filename: '100_IMG_0001.JPG',
    title: '',
    tags: '',
    album: '9f2c1ab4',
  }));

  // A shoot usually lands in one album, so the choice survives to the next
  // upload even though the title and hashtags start empty again.
  await waitFor(() => expect(screen.queryByLabelText(/Hashtags/i)).not.toBeInTheDocument());
  fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));
  expect((await screen.findByLabelText(/Album/i)).value).toBe('9f2c1ab4');
  expect(screen.getByLabelText(/Title/i).value).toBe('');
});

// The gallery upload endpoint answering a video's upload with its progress
// streamed as NDJSON, the way the backend does when asked for it.
const mockVideoUpload = (events) => {
  const base = global.fetch;
  global.fetch = jest.fn((url, options) => {
    if (String(url).includes('/api/gallery-upload')) {
      return ndjsonResponse(events).then(response => ({
        ...response,
        headers: { get: (name) => (name.toLowerCase() === 'content-type' ? 'application/x-ndjson' : null) },
      }));
    }
    return base(url, options);
  });
};

test('a video goes up with the frame on screen as its poster, and shows its progress', async () => {
  mockApi({
    photos: ['100_MVI_0042.MP4'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
  });
  mockVideoUpload([
    { type: 'start', total: 1000 },
    { type: 'progress', sent: 400, total: 1000 },
    { type: 'progress', sent: 1000, total: 1000 },
    { type: 'processing' },
    { type: 'done', status: 'uploaded', url: 'https://gallery.example/photo/7' },
  ]);

  // jsdom decodes no video and draws no canvas, so the player is given a
  // paused frame and the canvas an answer.
  const getContext = HTMLCanvasElement.prototype.getContext;
  const toDataURL = HTMLCanvasElement.prototype.toDataURL;
  HTMLCanvasElement.prototype.getContext = () => ({ drawImage: () => { } });
  HTMLCanvasElement.prototype.toDataURL = () => 'data:image/jpeg;base64,FRAME';
  try {
    render(<App />);
    await screen.findByRole('option', { name: /All Images \(1\)/i });
    const player = await waitFor(() => {
      const found = document.querySelector('video[data-photo-name="100_MVI_0042.MP4"]');
      expect(found).not.toBeNull();
      return found;
    });
    // The upload draws the frame off this player, so it must be readable
    // across origins in development.
    expect(player.getAttribute('crossorigin')).toBe('anonymous');
    Object.defineProperty(player, 'readyState', { value: 4 });
    Object.defineProperty(player, 'videoWidth', { value: 1920 });
    Object.defineProperty(player, 'videoHeight', { value: 1080 });
    Object.defineProperty(player, 'currentTime', { value: 3.4 });

    fireEvent.keyDown(window, { key: 's' });
    fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));

    expect(await screen.findByText('Upload Video to Gallery')).toBeInTheDocument();
    expect(screen.getByAltText('Poster frame at 0:03')).toHaveAttribute('src', 'data:image/jpeg;base64,FRAME');

    fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: 'Heron taking off' } });
    fireEvent.click(screen.getByRole('button', { name: /^Upload$/i }));

    await waitFor(() => expect(postedTo('/api/gallery-upload')).toEqual({
      directory: 'session-1',
      filename: '100_MVI_0042.MP4',
      title: 'Heron taking off',
      tags: '',
      album: '',
      poster: 'data:image/jpeg;base64,FRAME',
    }));
    const [, options] = global.fetch.mock.calls.find(([url]) => String(url).includes('/api/gallery-upload'));
    expect(options.headers.Accept).toBe('application/x-ndjson');
    // The upload finished, so the form closes
    await waitFor(() => expect(screen.queryByText('Upload Video to Gallery')).not.toBeInTheDocument());
  } finally {
    HTMLCanvasElement.prototype.getContext = getContext;
    HTMLCanvasElement.prototype.toDataURL = toDataURL;
  }
});

test('a failed video upload keeps the form open with what was typed', async () => {
  mockApi({
    photos: ['100_MVI_0042.MP4'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
  });
  mockVideoUpload([
    { type: 'start', total: 1000 },
    { type: 'error', status: 413, error: 'video is larger than 500 MB' },
  ]);
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });

  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));
  // jsdom has no frame to give, so the form says the gallery will use a
  // placeholder rather than showing a broken preview
  expect(await screen.findByText(/show a placeholder/i)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText(/Title/i), { target: { value: 'Heron' } });
  fireEvent.click(screen.getByRole('button', { name: /^Upload$/i }));

  expect(await screen.findByText('video is larger than 500 MB')).toBeInTheDocument();
  expect(postedTo('/api/gallery-upload').poster).toBeUndefined();
  expect(screen.getByText('Upload Video to Gallery')).toBeInTheDocument();
  expect(screen.getByLabelText(/Title/i).value).toBe('Heron');
});

const MB = 1 << 20;

test('a clip over the gallery limit goes up as the smaller copy picked', async () => {
  mockApi({
    photos: ['100_MVI_0042.MP4'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
    videoInfo: {
      size: 450 * MB,
      transcode_available: true,
      transcode_note: '',
      probe: { width: 3840, height: 2160, duration: 28.4, codec: 'hevc' },
      options: [
        { name: '1080p', label: '1080p', width: 1920, height: 1080, estimated_bytes: 22 * MB },
        { name: '720p', label: '720p', width: 1280, height: 720, estimated_bytes: 11 * MB },
      ],
      gallery_max_bytes: 100 * MB,
    },
  });
  mockVideoUpload([
    { type: 'transcoding', size: '720p', done: 14.2, duration: 28.4 },
    { type: 'transcoding', size: '720p', done: 28.4, duration: 28.4 },
    { type: 'start', total: 11 * MB },
    { type: 'progress', sent: 11 * MB, total: 11 * MB },
    { type: 'processing' },
    { type: 'done', status: 'uploaded', url: 'https://gallery.example/photo/7' },
  ]);
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));

  // What the clip is, against what the gallery takes
  expect(await screen.findByText('450 MB · 3840×2160 · 0:28 · HEVC')).toBeInTheDocument();
  expect(screen.getByText(/takes videos up to 100 MB, so this one needs a smaller copy/)).toBeInTheDocument();
  // The original cannot go, so the largest copy that fits is picked for it
  expect(screen.getByRole('radio', { name: /Original/ })).toBeDisabled();
  expect(screen.getByRole('radio', { name: /1080p.*about 22 MB · 1920×1080/ })).toBeChecked();

  fireEvent.click(screen.getByRole('radio', { name: /720p/ }));
  fireEvent.click(screen.getByRole('button', { name: /^Upload$/i }));

  await waitFor(() => expect(postedTo('/api/gallery-upload')).toMatchObject({
    filename: '100_MVI_0042.MP4',
    resolution: '720p',
  }));
  await waitFor(() => expect(screen.queryByText('Upload Video to Gallery')).not.toBeInTheDocument());
});

test('without ffmpeg a clip goes up as it is, and the form says how to get smaller copies', async () => {
  mockApi({
    photos: ['100_MVI_0042.MP4'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
    videoInfo: {
      size: 40 * MB,
      transcode_available: false,
      transcode_note: 'ffmpeg is not installed',
      probe: null,
      options: [],
      gallery_max_bytes: 100 * MB,
    },
  });
  mockVideoUpload([{ type: 'start', total: 40 * MB }, { type: 'done', status: 'uploaded', url: '' }]);
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));

  expect(await screen.findByText(/install ffmpeg \(ffmpeg is not installed\)/)).toBeInTheDocument();
  expect(screen.getByText('The gallery takes videos up to 100 MB.')).toBeInTheDocument();
  expect(screen.getAllByRole('radio')).toHaveLength(1);
  expect(screen.getByRole('radio', { name: /Original/ })).toBeChecked();

  fireEvent.click(screen.getByRole('button', { name: /^Upload$/i }));
  await waitFor(() => expect(postedTo('/api/gallery-upload')).not.toBeNull());
  expect(postedTo('/api/gallery-upload').resolution).toBeUndefined();
});

test('a clip over the limit with no smaller copy to be had cannot be sent', async () => {
  mockApi({
    photos: ['100_MVI_0042.MP4'],
    gallery: { configured: true, base_url: 'https://gallery.example' },
    videoInfo: {
      size: 450 * MB, transcode_available: false, transcode_note: 'ffmpeg is not installed',
      probe: null, options: [], gallery_max_bytes: 100 * MB,
    },
  });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: /Upload to Gallery/i }));

  expect(await screen.findByText(/so this one needs a smaller copy/)).toBeInTheDocument();
  expect(screen.getByText(/install ffmpeg/)).toBeInTheDocument();
  // Sending it would only end in the gallery's 413 after 450 MB had gone up
  expect(screen.getByRole('button', { name: /^Upload$/i })).toBeDisabled();
  fireEvent.keyDown(screen.getByLabelText(/Title/i), { key: 'Enter' });
  expect(postedTo('/api/gallery-upload')).toBeNull();
});

test('gallery upload button stays hidden when the backend has no gallery configured', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG'], gallery: { configured: false, base_url: '' } });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: /Save 1 Selection/i });
  expect(screen.queryByRole('button', { name: /Upload to Gallery/i })).not.toBeInTheDocument();
});

test('the editor posts the slider values and flags the photo as edited', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'],
    editResult: { status: 'edited', edit: { exposure: 0.5, black: 20 } },
  });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });

  // Nothing is edited yet, so there is nothing to compare against
  expect(screen.queryByRole('button', { name: /Compare Original/i })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
  fireEvent.change(await screen.findByLabelText(/^Exposure$/i), { target: { value: '0.5' } });
  fireEvent.change(screen.getByLabelText(/^Black level$/i), { target: { value: '20' } });
  fireEvent.change(screen.getByLabelText(/^Highlights$/i), { target: { value: '-60' } });
  fireEvent.change(screen.getByLabelText(/^Shadows$/i), { target: { value: '45' } });
  fireEvent.change(screen.getByLabelText(/^Sky$/i), { target: { value: '70' } });
  fireEvent.change(screen.getByLabelText(/^Horizon$/i), { target: { value: '40' } });
  fireEvent.change(screen.getByLabelText(/^Temperature$/i), { target: { value: '12' } });
  fireEvent.change(screen.getByLabelText(/^Tint$/i), { target: { value: '-8' } });
  fireEvent.click(screen.getByRole('button', { name: /Apply Edit/i }));

  await waitFor(() => expect(postedTo('/api/edit-photo')).toEqual({
    directory: 'session-1',
    photo: '100_IMG_0001.JPG',
    flip: false,
    crop: null,
    temperature: 12,
    tint: -8,
    exposure: 0.5,
    black: 20,
    highlights: -60,
    shadows: 45,
    sky: 70,
    horizon: 40,
    masks: [],
  }));

  // A successful edit closes the modal and marks the photo everywhere it appears
  await waitFor(() => expect(screen.queryByLabelText(/^Black level$/i)).not.toBeInTheDocument());

  expect(await screen.findByText('EDITED')).toBeInTheDocument();
  expect(container.querySelectorAll('.carousel-thumbnail.edited').length).toBeGreaterThan(0);
});

test('the editor takes the place of the photo and its controls, and Cancel brings them back', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'] });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });

  fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
  await screen.findByLabelText(/^Exposure$/i);
  // Not a dialog over the review screen: the photo, film strip and review
  // buttons make way so the preview can be as large as the photo was.
  expect(container.querySelector('.modal-overlay')).toBeNull();
  expect(container.querySelector('.App-main .edit-workspace')).toBeInTheDocument();
  expect(container.querySelector('.main-photo-area')).toBeNull();
  expect(container.querySelector('.carousel-wrapper')).toBeNull();
  expect(screen.queryByRole('button', { name: /^Next/i })).not.toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /^Cancel/i }));
  await waitFor(() => expect(container.querySelector('.edit-workspace')).toBeNull());
  expect(screen.getByRole('button', { name: /^Next/i })).toBeInTheDocument();
  expect(container.querySelector('.main-photo-area')).toBeInTheDocument();
});

test('the editor offers a grey-point picker, idle until the photo has loaded', async () => {
  mockApi({ photos: ['100_IMG_0001.JPG'] });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });

  fireEvent.click(screen.getByRole('button', { name: /^Edit$/i }));
  const picker = await screen.findByRole('button', { name: /^Pick grey$/i });
  expect(picker).toHaveAttribute('aria-pressed', 'false');
  // There is nothing to sample until the preview has the photo, so the button
  // waits rather than arming onto an empty canvas.
  expect(picker).toBeDisabled();
  expect(screen.getByLabelText(/^Temperature$/i)).toBeInTheDocument();
});

test('an edited photo can be compared against its backed-up original', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG', '100_IMG_0002.JPG'],
    edits: { '100_IMG_0001.JPG': { exposure: 1, black: 0 } },
  });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });

  fireEvent.click(await screen.findByRole('button', { name: /Compare Original/i }));

  await waitFor(() => expect(container.querySelector('.comparison-container')).toBeInTheDocument());
  // The left-hand pane reads the pristine copy out of unedited/
  expect(container.querySelector('img[src*="/unedited/"]')).toBeInTheDocument();
  expect(screen.getByText('ORIGINAL')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: /Hide Original/i }));
  await waitFor(() => expect(container.querySelector('.comparison-container')).toBeNull());
});

test('reverting an edit restores the original and drops the edited marks', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG'],
    edits: { '100_IMG_0001.JPG': { exposure: 1, black: 0 } },
  });
  const { container } = render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  await screen.findByText('EDITED');

  fireEvent.click(screen.getByRole('button', { name: /^Edit ✎$/i }));
  fireEvent.click(await screen.findByRole('button', { name: /Revert to Original/i }));

  await waitFor(() => expect(postedTo('/api/revert-photo')).toEqual({
    directory: 'session-1',
    photo: '100_IMG_0001.JPG',
  }));
  await waitFor(() => expect(screen.queryByText('EDITED')).not.toBeInTheDocument());
  expect(container.querySelectorAll('.carousel-thumbnail.edited')).toHaveLength(0);
  expect(screen.queryByRole('button', { name: /Compare Original/i })).not.toBeInTheDocument();
});

test('RAW files cannot be edited', async () => {
  mockApi({ photos: ['100_IMG_0001.CR3'] });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  expect(screen.getByRole('button', { name: /^Edit$/i })).toBeDisabled();
});

test('deleting every photo in a session moves on once the backend removes its folder', async () => {
  mockApi({
    photos: ['100_IMG_0001.JPG'],
    directories: [
      { name: 'session-1', photo_count: 1, selected_count: 0 },
      { name: 'session-2', photo_count: 3, selected_count: 0 },
    ],
  });
  const baseFetch = global.fetch;
  let removed = false;
  global.fetch = jest.fn((url, options) => {
    const path = String(url);
    if (path.includes('/api/delete-photos')) {
      removed = true;
      return Promise.resolve({ ok: true, json: () => Promise.resolve({ deleted: 1, errors: 0, not_found: 0, directory_removed: true }) });
    }
    if (removed && path.includes('/api/directories')) {
      return Promise.resolve({ ok: true, json: () => Promise.resolve([{ name: 'session-2', photo_count: 3, selected_count: 0 }]) });
    }
    return baseFetch(url, options);
  });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(1\)/i });
  fireEvent.keyDown(window, { key: 'd' });
  const deletedOption = await screen.findByRole('option', { name: 'Marked for Deletion (1)' });
  fireEvent.change(deletedOption.closest('select'), { target: { value: deletedOption.value } });
  fireEvent.click(await screen.findByRole('button', { name: 'Delete 1 from Disk' }));
  fireEvent.click(screen.getByRole('button', { name: 'Delete' }));

  await waitFor(() => expect(global.fetch.mock.calls.some(([url]) => String(url).includes('/api/photos?directory=session-2'))).toBe(true));
  const selector = screen.getByRole('combobox', { name: 'Imported folder' });
  expect(selector).toHaveValue('session-2 (0 / 3)');
  fireEvent.focus(selector);
  expect(screen.queryByRole('option', { name: /session-1/ })).not.toBeInTheDocument();
});

const HIKE = { name: '2025-11-02 Hike', photo_count: 40, selected_count: 0 };
const CALENDAR = { name: '.folder-0123456789ab', photo_count: 2, selected_count: 0, folder: true, label: 'calendar', path: '/home/me/calendar' };

// mockApi plus the endpoints that open and close folders.
const mockFolders = ({ directories, photos = ['jan.jpg', 'feb.jpg'], saved = [] }) => {
  mockApi({ photos, saved, directories });
  let closed = false;
  const baseFetch = global.fetch;
  const reply = (data, ok = true) => Promise.resolve({ ok, json: () => Promise.resolve(data) });
  global.fetch = jest.fn((url, options) => {
    const path = String(url);
    if (path.includes('/api/browse-folders')) {
      const at = new URL(path).searchParams.get('path');
      return reply(at === '/home/me/calendar'
        ? { path: '/home/me/calendar', parent: '/home/me', folders: [], photo_count: 2 }
        : { path: '/home/me', parent: '/home', folders: [{ name: 'calendar', path: '/home/me/calendar' }], photo_count: 0 });
    }
    if (path.includes('/api/open-folder')) {
      return JSON.parse(options.body).path === '/home/me/calendar'
        ? reply({ directory: CALENDAR.name, directories: [HIKE, CALENDAR] })
        : reply({ error: 'there is no folder at /nope' }, false);
    }
    if (path.includes('/api/close-folder')) {
      closed = true;
      return reply({ directory: '', directories: [HIKE] });
    }
    // The list is read again after closing, and no longer has the folder
    if (closed && path.includes('/api/directories')) return reply([HIKE]);
    return baseFetch(url, options);
  });
};

test('Open Folder browses to a folder and reviews it with the import controls out of the way', async () => {
  mockFolders({ directories: [HIKE] });
  render(<App />);
  expect(await screen.findByRole('button', { name: 'Import' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Open Folder…' }));
  fireEvent.click(await screen.findByRole('button', { name: 'calendar' }));
  expect(await screen.findByText('2 photos in this folder')).toBeInTheDocument();
  // The folder clicked is gone, but the focus stays in the dialog, and the
  // review shortcuts don't reach the photo behind it either way
  expect(screen.getByRole('dialog', { name: 'Open Folder' })).toContainElement(document.activeElement);
  fireEvent.keyDown(window, { key: 'd' });
  expect(screen.getByRole('option', { name: 'Marked for Deletion (0)' })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Open This Folder' }));

  await waitFor(() => expect(screen.getByRole('combobox', { name: 'Imported folder' })).toHaveValue('calendar (0 / 2)'));
  expect(screen.queryByRole('dialog', { name: 'Open Folder' })).not.toBeInTheDocument();
  expect(postedTo('/api/open-folder')).toEqual({ path: '/home/me/calendar' });
  expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/photos?directory=.folder-0123456789ab'));
  // Nothing about the card or a session's folder is on offer...
  for (const name of ['Import', 'Rename Folder', 'Delete Already Imported from SD Card']) {
    expect(screen.queryByRole('button', { name })).not.toBeInTheDocument();
  }
  // ...but reviewing works as ever, and posts under the folder's id
  await screen.findByRole('option', { name: /All Images \(2\)/i });
  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: 'Save 1 Selection' }));
  await waitFor(() => expect(postedTo('/api/save')).toEqual({ directory: CALENDAR.name, selected_files: ['jan.jpg'] }));
});

test('a folder that cannot be opened says why and keeps the form open', async () => {
  mockFolders({ directories: [HIKE] });
  render(<App />);
  fireEvent.click(await screen.findByRole('button', { name: 'Open Folder…' }));
  await screen.findByRole('button', { name: 'calendar' });
  const field = screen.getByLabelText('Folder path');
  fireEvent.change(field, { target: { value: '/nope' } });
  fireEvent.keyDown(field, { key: 'Enter' });
  expect(await screen.findByRole('alert')).toHaveTextContent('there is no folder at /nope');
  expect(field).toHaveValue('/nope');
});

test('a reload comes back to the folder being worked in, and closing it returns to the sessions', async () => {
  localStorage.setItem('camera-rip.last-folder', CALENDAR.name);
  mockFolders({ directories: [HIKE, CALENDAR] });
  render(<App />);
  const selector = await screen.findByRole('combobox', { name: 'Imported folder' });
  expect(selector).toHaveValue('calendar (0 / 2)');
  expect(screen.getByText('/home/me/calendar')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Close Folder' }));
  expect(await screen.findByRole('button', { name: 'Import' })).toBeInTheDocument();
  expect(postedTo('/api/close-folder')).toEqual({ directory: CALENDAR.name });
  fireEvent.focus(selector);
  expect(screen.getByRole('option', { name: /Hike/ })).toBeInTheDocument();
  expect(screen.queryByRole('option', { name: /calendar/ })).not.toBeInTheDocument();
  await waitFor(() => expect(localStorage.getItem('camera-rip.last-folder')).toBeNull());
});

test('Refresh picks up photos added to the folder, staying on the same photo with its mark', async () => {
  const photos = ['feb.jpg', 'mar.jpg'];
  mockFolders({ directories: [{ ...CALENDAR, start: true }], photos });
  render(<App />);
  await screen.findByRole('option', { name: /All Images \(2\)/i });
  fireEvent.click(screen.getByRole('button', { name: /^Next$/i }));
  fireEvent.keyDown(window, { key: 's' });
  await screen.findByRole('button', { name: 'Save 1 Selection' });

  photos.splice(0, photos.length, 'apr.jpg', 'feb.jpg', 'mar.jpg');
  mockFolders({ directories: [{ ...CALENDAR, start: true }], photos });
  fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
  // Raw files may have been added too, which is what enables Export RAW
  await waitFor(() => expect(global.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/export-status?')));

  await screen.findByRole('option', { name: /All Images \(3\)/i });
  expect(screen.getAllByText('3 / 3')).not.toHaveLength(0);
  expect(screen.getByRole('button', { name: 'Save 1 Selection' })).toBeInTheDocument();
});

test("a folder's own file in selected/ is not taken for the photo once an edit or a save skips it", async () => {
  const photos = ['jan.jpg', 'feb.jpg'];
  mockFolders({ directories: [{ ...CALENDAR, start: true }], photos, saved: ['jan.jpg'] });
  render(<App />);
  await screen.findByRole('option', { name: /Selected Only \(1\)/i });
  fireEvent.keyDown(window, { key: 'e' });
  const apply = await screen.findByRole('button', { name: /Apply Edit/i });
  fireEvent.click(screen.getByRole('button', { name: /Flip horizontally/i }));
  // The backend no longer lists it: the copy there lacks the edit
  mockFolders({ directories: [{ ...CALENDAR, start: true }], photos, saved: [] });
  fireEvent.click(apply);
  expect(await screen.findByText(/The copy of jan\.jpg in selected\/ was there before/)).toBeInTheDocument();
  await screen.findByRole('option', { name: /Selected Only \(0\)/i });

  // Saving skips it as well, so it stays selected rather than turning saved
  const baseFetch = global.fetch;
  global.fetch = jest.fn((url, options) => String(url).includes('/api/save')
    ? Promise.resolve({ ok: true, json: () => Promise.resolve({ message: 'Saved 0 files; 1 left alone', kept: ['jan.jpg'] }) })
    : baseFetch(url, options));
  fireEvent.keyDown(window, { key: 's' });
  fireEvent.click(await screen.findByRole('button', { name: 'Save 1 Selection' }));
  expect(await screen.findByText('Saved 0 files; 1 left alone')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save 1 Selection' })).toBeInTheDocument();
});
