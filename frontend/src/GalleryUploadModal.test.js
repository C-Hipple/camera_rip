import { defaultResolution, formatSize } from './GalleryUploadModal';

const MB = 1 << 20;
const options = [
  { name: '1080p', estimated_bytes: 95 * MB },
  { name: '720p', estimated_bytes: 45 * MB },
  { name: '480p', estimated_bytes: 20 * MB },
];

test('a clip the gallery takes goes as it is', () => {
  expect(defaultResolution({ size: 60 * MB, gallery_max_bytes: 100 * MB, options })).toBe('');
  // A gallery that does not say its limit is taken at its word
  expect(defaultResolution({ size: 600 * MB, gallery_max_bytes: 0, options })).toBe('');
  expect(defaultResolution(null)).toBe('');
});

test('a clip over the limit goes as the largest copy that comfortably fits', () => {
  // 95 MB is under 100 MB, but an estimate that close could come out over it
  expect(defaultResolution({ size: 400 * MB, gallery_max_bytes: 100 * MB, options })).toBe('720p');
  // Nothing fits: the smallest there is
  expect(defaultResolution({ size: 4000 * MB, gallery_max_bytes: 10 * MB, options })).toBe('480p');
  // No copies to be had (no ffmpeg): the original, for the gallery to judge
  expect(defaultResolution({ size: 400 * MB, gallery_max_bytes: 100 * MB, options: [] })).toBe('');
});

test('formatSize keeps a decimal where it matters', () => {
  expect(formatSize(450 * MB)).toBe('450 MB');
  expect(formatSize(1.1 * MB)).toBe('1.1 MB');
  expect(formatSize(8 * MB)).toBe('8 MB');
  expect(formatSize(2.5 * 1024 * MB)).toBe('2.5 GB');
  expect(formatSize(300 * 1024)).toBe('300 KB');
});
