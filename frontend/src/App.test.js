import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import App from './App';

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

const mockApi = ({ photos = [], saved = [], gallery = null, albums = [], upload = null, edits = {}, editResult = null, directories = null, sdSpace = null, blurry = [] } = {}) => {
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
    if (path.includes('/api/directories')) return jsonResponse(sessions);
    if (path.includes('/api/photos?')) return jsonResponse(photos);
    if (path.includes('/api/selected-photos')) return jsonResponse(saved);
    if (path.includes('/api/export-status')) return jsonResponse({ selected_count: saved.length, raw_count: 0, missing_count: 0 });
    if (path.includes('/api/sd-space')) return jsonResponse(sdSpace || { usb_connected: false });
    if (path.includes('/api/gallery-config')) return jsonResponse(gallery || { configured: false, base_url: '' });
    if (path.includes('/api/gallery-albums')) return jsonResponse({ albums });
    if (path.includes('/api/gallery-upload')) return jsonResponse(upload || { status: 'uploaded', url: '' });
    if (path.includes('/api/edit-photo')) return jsonResponse(editResult || { status: 'edited', edit: { exposure: 0, black: 0 } });
    if (path.includes('/api/revert-photo')) return jsonResponse({ status: 'reverted' });
    if (path.includes('/api/edits')) return jsonResponse(edits);
    return jsonResponse({});
  });
};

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
  expect(await screen.findByRole('option', { name: '2025-12-11 Holiday Party (12 / 200)' })).toBeInTheDocument();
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
    crop: null,
    temperature: 12,
    tint: -8,
    exposure: 0.5,
    black: 20,
    highlights: -60,
    shadows: 45,
    sky: 70,
    horizon: 40,
  }));

  // A successful edit closes the modal and marks the photo everywhere it appears
  await waitFor(() => expect(screen.queryByLabelText(/^Black level$/i)).not.toBeInTheDocument());

  expect(await screen.findByText('EDITED')).toBeInTheDocument();
  expect(container.querySelectorAll('.carousel-thumbnail.edited').length).toBeGreaterThan(0);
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
