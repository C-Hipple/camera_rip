import { frameDelay, gifCanvasSize, gifFitRect, gifSequence, FPS_STEPS } from './GifModal';

// The same cases as TestGIFCanvasSizeAndFit and TestGIFSequence in
// backend-go/gif_test.go, so the preview and the file cannot drift apart.
test('the preview is sized and letterboxed as the backend sizes the GIF', () => {
  expect(gifCanvasSize(6000, 4000, 640)).toEqual({ width: 640, height: 427 });
  expect(gifCanvasSize(4000, 6000, 640)).toEqual({ width: 427, height: 640 });
  expect(gifCanvasSize(300, 200, 640)).toEqual({ width: 300, height: 200 });
  expect(gifFitRect(4000, 6000, 640, 427)).toEqual({ x: 177, y: 0, width: 285, height: 427 });
  expect(gifFitRect(6000, 4000, 640, 427)).toEqual({ x: 0, y: 0, width: 640, height: 427 });
});

test('a bounce plays back down without repeating either end', () => {
  expect(gifSequence(3, false)).toEqual([0, 1, 2]);
  expect(gifSequence(4, true)).toEqual([0, 1, 2, 3, 2, 1]);
  expect(gifSequence(2, true)).toEqual([0, 1]);
});

test('every frame rate on offer is a delay a browser plays as asked', () => {
  expect(frameDelay(10)).toBe(10);
  expect(frameDelay(0.5)).toBe(200);
  expect(frameDelay(30)).toBe(3);
  FPS_STEPS.forEach(fps => {
    expect(frameDelay(fps)).toBeGreaterThanOrEqual(2);
  });
});
